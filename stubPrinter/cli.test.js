// Runs the compiled CLI against the fake printer. Start it from src/ with
// "npm run test:cli". Port 8899 has to be free.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const cliPath = path.join(__dirname, '..', 'src', 'cliDist', 'cli', 'cli.js');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'adventurer-cli-'));
const gcodePath = path.join(folder, 'My Part.gcode');

// Keep settings and logs out of the real app's data folder.
const environment = { ...process.env, HOME: folder, APPDATA: folder, XDG_CONFIG_HOME: folder };
delete environment.ADVENTURER_PRINTER;

let stub;

const run = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: environment });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => stdout += d);
    child.stderr.on('data', (d) => stderr += d);
    child.on('close', (exitCode) => resolve({
        exitCode,
        stderr,
        stdout,
        json: stdout.startsWith('{') ? JSON.parse(stdout) : null,
    }));
});

const startStub = (variables) => new Promise((resolve, reject) => {
    stub = spawn(process.execPath, [path.join(__dirname, 'stubPrinter.js')], { env: { ...process.env, ...variables } });
    stub.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    stub.on('exit', () => reject(new Error('The fake printer stopped. Is port 8899 in use?')));
});

const stopStub = () => new Promise((resolve) => {
    stub.removeAllListeners('exit');
    stub.on('exit', resolve);
    stub.kill();
});

before(async () => {
    fs.writeFileSync(gcodePath, ';TIME:60\nG28\nG1 X10 Y10 Z0.3 F3000\nG1 X20 E1\n');
    await startStub({ STUB_PRINT_SECONDS: '25' });
});

after(async () => {
    await stopStub();
    fs.rmSync(folder, { recursive: true, force: true });
});

test('needs a printer address, then remembers it', async () => {
    const missing = await run('status');
    assert.equal(missing.exitCode, 2);
    assert.equal(missing.json.error.code, 'usage');

    assert.equal((await run('use', '127.0.0.1')).exitCode, 0);

    const status = await run('status');
    assert.equal(status.exitCode, 0);
    assert.equal(status.json.state, 'idle');
    assert.equal(status.json.progress, null);
    assert.equal(status.json.bed.target, 0);
});

test('uses the printer the desktop app last connected to', async () => {
    const file = fs.readdirSync(folder, { recursive: true }).find(name => name.endsWith('last-printer.json'));
    const filePath = path.join(folder, file);
    const saved = fs.readFileSync(filePath, 'utf8');

    // What the app writes after connecting.
    fs.writeFileSync(filePath, JSON.stringify({ printer: 'localhost' }));
    assert.equal((await run('status')).json.printer, 'localhost');

    // A damaged file counts as no printer.
    fs.writeFileSync(filePath, '{');
    assert.equal((await run('status')).json.error.code, 'usage');

    fs.writeFileSync(filePath, saved);
});

test('rejects wrong usage and unprintable files', async () => {
    for (const args of [['nope'], ['print'], ['print', 'a', 'b'], ['status', '--nope'], ['light', 'blue'],
        ['send', 'hello'], ['send', 'M105\n~M26'], ['wait', '--timeout', 'soon']]) {
        const result = await run(...args);
        assert.equal(result.exitCode, 2, args.join(' '));
        assert.equal(result.json.ok, false);
    }

    fs.writeFileSync(path.join(folder, 'model.stl'), 'solid');
    fs.writeFileSync(path.join(folder, 'empty.gcode'), '');
    assert.equal((await run('print', path.join(folder, 'model.stl'))).json.error.code, 'unsupported_file');
    assert.equal((await run('print', path.join(folder, 'empty.gcode'))).json.error.code, 'unsupported_file');
    assert.equal((await run('print', path.join(folder, 'missing.gcode'))).json.error.code, 'file_not_found');
    assert.equal((await run('print-stored', 'missing.gx')).json.error.code, 'file_not_found');
});

test('checks files and refuses prints outside the build volume', async () => {
    const check = await run('check', gcodePath);
    assert.equal(check.json.printTimeSeconds, 60);
    assert.deepEqual(check.json.extents, { minX: 10, maxX: 20, minY: 10, maxY: 10, maxZ: 0.3 });

    const files = {
        wide: 'G1 X-76 Y0 Z0.3\nG1 X10 E1\n',
        tall: 'G1 X0 Y0 Z151\nG1 X10 E1\n',
        relative: 'M83\nG1 X0 Y0 Z0.3\nG1 Y80 E1\n',
    };
    for (const [name, content] of Object.entries(files)) {
        const filePath = path.join(folder, name + '.gcode');
        fs.writeFileSync(filePath, content);
        assert.equal((await run('print', filePath)).json.error.code, 'does_not_fit', name);
        assert.equal((await run('upload', filePath)).json.error.code, 'does_not_fit', name);
    }

    const noMoves = path.join(folder, 'no moves.gcode');
    fs.writeFileSync(noMoves, 'G28\nG1 X10\n');
    assert.equal((await run('print', noMoves)).json.error.code, 'unsupported_file');
    assert.equal((await run('status')).json.state, 'idle');
});

test('understands PrusaSlicer files', async () => {
    const filePath = path.join(folder, 'prusa.gcode');
    fs.writeFileSync(filePath, ';TARGET_MACHINE.NAME:Adventurer 3\nM140 S60\nM109 S210\n;End Start\nG21 ; mm\n'
        + 'G1 Z.3 F600\nG1 X-.5 Y2 E1.5\n;end gcode\nG91\n'
        + '; filament used [mm] = 2249.11\n; estimated printing time (normal mode) = 1h 2m 3s\n');

    const { json } = await run('check', filePath);
    assert.equal(json.slicedFor, 'Adventurer 3');
    assert.equal(json.printTimeSeconds, 3723);
    assert.equal(json.filamentMetres, 2.25);
    assert.equal(json.nozzleTemperature, 210);
    assert.equal(json.bedTemperature, 60);

    const { CuraToFlashforge } = require('../src/cliDist/printerSdk/curaToFlashforge.js');
    const converted = CuraToFlashforge.Convert(fs.readFileSync(filePath, 'latin1')).text;
    assert.doesNotMatch(converted, /G21/);
    assert.match(converted, /G1 X-\.5 Y2 E1\.5 F600/);
});

test('info, light and raw commands', async () => {
    assert.deepEqual((await run('info')).json.buildVolume, { x: 150, y: 150, z: 150 });
    assert.equal((await run('light', 'on')).json.light, true);
    assert.ok((await run('send', 'M503')).json.response.some((line) => line.includes('M92')));
});

test('prints, refuses a second print, pauses, resumes, stops', async () => {
    const print = await run('print', gcodePath);
    assert.equal(print.exitCode, 0, print.stdout);
    assert.equal(print.json.storedAs, 'My Part.gx');

    const status = await run('status');
    assert.equal(status.json.state, 'printing');
    assert.equal(status.json.file, 'My Part.gx');
    assert.equal(typeof status.json.progress, 'number');

    for (const args of [['print', gcodePath], ['upload', gcodePath], ['print-stored', 'My Part.gx']]) {
        const refused = await run(...args);
        assert.equal(refused.exitCode, 4, args.join(' '));
        assert.equal(refused.json.error.code, 'busy');
    }

    assert.equal((await run('resume')).json.error.code, 'not_paused');
    assert.equal((await run('pause')).exitCode, 0);
    assert.equal((await run('status')).json.state, 'paused');
    assert.equal((await run('resume')).exitCode, 0);
    assert.equal((await run('wait', '--timeout', '0.01')).exitCode, 5);

    assert.equal((await run('stop')).exitCode, 0);
    assert.equal((await run('status')).json.state, 'idle');
    assert.equal((await run('pause')).json.error.code, 'not_printing');
});

test('prints a stored file and waits for the end', async () => {
    const result = await run('print-stored', 'My Part.gx', '--wait');
    assert.equal(result.exitCode, 0, result.stdout);
    assert.equal(result.json.state, 'idle');
    assert.equal(result.json.wasPrinting, true);
    assert.match(result.stderr, /printing: \d+ %/);
});

test('reads one camera frame from an MJPEG stream', async () => {
    const { ReadCameraFrameAsync } = require('../src/cliDist/cli/cameraSnapshot.js');
    const frame = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const camera = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace;boundary=b' });
        response.write('--b\r\nContent-Type: image/jpeg\r\n\r\n');
        response.write(frame.subarray(0, 4));
        setTimeout(() => response.write(Buffer.concat([frame.subarray(4), Buffer.from('\r\n--b\r\n')])), 50);
    });
    await new Promise((resolve) => camera.listen(0, '127.0.0.1', resolve));

    assert.deepEqual(await ReadCameraFrameAsync('http://127.0.0.1:' + camera.address().port), frame);
    camera.closeAllConnections();
    camera.close();
});

test('reports an unreachable printer', async () => {
    await stopStub();
    const result = await run('status');
    assert.equal(result.exitCode, 3);
    assert.equal(result.json.error.code, 'unreachable');
    await startStub({});
});
