// Runs the compiled CLI against the fake printer. Start it from src/ with
// "npm run test:cli". Port 8899 has to be free. The test for a camera that is off
// needs port 8080 to be free as well and is skipped otherwise.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const cliPath = path.join(__dirname, '..', 'src', 'cliDist', 'cli', 'cli.js');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'adventurer-cli-'));
const gcodePath = path.join(folder, 'My Part.gcode');

// Keep settings and logs out of the real app's data folder.
const environment = { ...process.env, HOME: folder, APPDATA: folder, XDG_CONFIG_HOME: folder, ADVENTURER_WAIT_POLL_MS: '500' };
delete environment.ADVENTURER_PRINTER;

let stub;
let connections = 0;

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
    stub.stdout.on('data', (d) => {
        connections += String(d).split('Client connected').length - 1;
        if (String(d).includes('listening')) {
            resolve();
        }
    });
    stub.on('exit', () => reject(new Error('The fake printer stopped. Is port 8899 in use?')));
});

const stopStub = () => new Promise((resolve) => {
    stub.removeAllListeners('exit');
    stub.on('exit', resolve);
    stub.kill();
});

before(async () => {
    fs.writeFileSync(gcodePath, ';TIME:60\nG28\nG1 X10 Y10 Z0.3 F3000\nG1 X20 E1\n');
    await startStub({ STUB_PRINT_SECONDS: '12' });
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
        'after a relative move': 'G1 X0 Y0 Z0.3\nG1 X10 E1\nG91\nG1 Z5\nG90\nG1 X90 E5\n',
        'by a relative move': 'G1 X70 Y0 Z0.3\nG91\nG1 X10 E1\n',
        'with leading zeros': 'G01 X0 Y0 Z0.3\nG01 X90 E1\n',
    };
    for (const [name, content] of Object.entries(files)) {
        const filePath = path.join(folder, name + '.gcode');
        fs.writeFileSync(filePath, content);
        assert.equal((await run('print', filePath)).json.error.code, 'does_not_fit', name);
        assert.equal((await run('upload', filePath)).json.error.code, 'does_not_fit', name);
    }

    const relativeStart = path.join(folder, 'relative start.gcode');
    fs.writeFileSync(relativeStart, 'G91\nG1 Z5\nG90\nG1 X0 Y0 Z0.3\nG1 X10 E1\nG91\nG1 E-2\nG1 X200 Z5\n');
    assert.deepEqual((await run('check', relativeStart)).json.extents, { minX: 0, maxX: 10, minY: 0, maxY: 0, maxZ: 0.3 });

    const arcs = path.join(folder, 'arcs.gcode');
    fs.writeFileSync(arcs, 'G1 X0 Y0 Z0.3\nG1 X10 E1\nG2 X20 Y0 I5 J0 E2\n');
    assert.equal((await run('check', arcs)).json.arcs, true);
    assert.equal((await run('print', arcs)).json.error.code, 'unsupported_file');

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

test('names the tool in temperature changes and lets E count up', () => {
    const { CuraToFlashforge } = require('../src/cliDist/printerSdk/curaToFlashforge.js');
    const body = (...lines) => CuraToFlashforge.Convert(['M104 S210', ';End Start', ...lines, ';end gcode', 'M104 S0 T0'].join('\n'))
        .text.trim().split('\n');

    assert.deepEqual(
        body('M82 ; absolute', 'G92 E0', 'M104 S200 ; set temperature', 'M104 S190.0', 'M104 S180 T1',
            'G1 E5 F1500', 'G1 X1 E7', 'G1 E2', 'G92 E0', 'G1 X9', 'G1 E5', 'G1 X1 E6.5'),
        ['M104 S210', ';End Start', 'M82 ; absolute', 'G92 E0', 'M104 S200 T0', 'M104 S190 T0', 'M104 S180 T1',
            'G1 E5 F1500', 'G1 X1 E7 F1500', 'G1 E2 F1500', 'G1 X9 F1500', 'G1 E7 F1500', 'G1 X1 E8.5 F1500',
            ';end gcode', 'M104 S0 T0']);

    // An end block that extrudes gets its own count back.
    assert.match(CuraToFlashforge.Convert(';End Start\nG1 E5 F1500\nG92 E0\nG1 X1 E1\n;end gcode\nG1 E-1\n').text,
        /G1 X1 E6 F1500\nG92 E1\n;end gcode\nG1 E-1\n/);

    // Converting twice changes nothing.
    const once = CuraToFlashforge.Convert(';End Start\nG1 E5 F1500\nG92 E0\nG1 X1 E1\n;end gcode\n').text;
    assert.equal(CuraToFlashforge.Convert(once).text.replace(/G92.*\n/g, ''), once.replace(/G92.*\n/g, ''));

    // Relative extrusion keeps its values, and a very long count is reset.
    assert.deepEqual(body('M83', 'G1 E-5 F1500', 'G92 E0', 'G1 E5').slice(2, -2), ['M83', 'G1 E-5 F1500', 'G92 E0', 'G1 E5 F1500']);
    assert.deepEqual(body('G1 X1 E10001 F60', 'G92 E0', 'G1 X2 E1').slice(2, -2), ['G1 X1 E10001 F60', 'G92 E0', 'G1 X2 E1 F60']);
});

test('leaves control to another app, except for stop', async () => {
    const otherApp = net.connect(8899, '127.0.0.1');
    let received = '';
    otherApp.on('data', (data) => received += data);
    const send = async (command, reply) => {
        received = '';
        otherApp.write(command + '\n');
        while (!received.includes(reply)) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    };

    // The command before this one has released control.
    await send('~M601 S1', 'Control Success');

    const refused = await run('status');
    assert.equal(refused.exitCode, 4);
    assert.equal(refused.json.error.code, 'in_use');
    await send('~M601 S1', 'Control failed');

    assert.equal((await run('stop')).exitCode, 0);

    // An app that goes without releasing control only blocks it for a while.
    await send('~M601 S1', 'Control Success');
    otherApp.destroy();
    assert.equal((await run('status')).exitCode, 0);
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

test('keeps umlauts in file names', async () => {
    const filePath = path.join(folder, 'Größe 5.gcode');
    fs.copyFileSync(gcodePath, filePath);
    const { storedAs } = (await run('print', filePath)).json;
    assert.equal((await run('status')).json.file, storedAs);
    assert.equal((await run('stop')).exitCode, 0);
});

test('prints a stored file and waits for the end', async () => {
    const result = await run('print-stored', 'My Part.gx', '--wait');
    assert.equal(result.exitCode, 0, result.stdout);
    assert.equal(result.json.state, 'idle');
    assert.equal(result.json.wasPrinting, true);
    assert.match(result.stderr, /printing: \d+ %/);
});

test('watches the camera while waiting instead of asking the printer', async () => {
    assert.equal((await run('print', gcodePath)).exitCode, 0);
    const before = connections;
    const waiting = run('wait');
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal((await run('status')).json.state, 'printing');

    const result = await waiting;
    assert.equal(result.exitCode, 0);
    assert.equal(result.json.wasPrinting, true);
    // Two for wait, at the start and at the end, and one for status.
    assert.equal(connections - before, 3);
});

test('reports a printer that accepts connections but does not answer', async () => {
    await stopStub();
    await startStub({ STUB_PRINT_SECONDS: '60', STUB_GO_SILENT_AFTER_MS: '1' });
    // Nothing prints and nothing answers: the error is reported, not "still running".
    const result = await run('wait', '--timeout', '0.01');
    assert.equal(result.exitCode, 5);
    assert.doesNotMatch(result.json.error.message, /still running/);
    await stopStub();
    await startStub({ STUB_PRINT_SECONDS: '12' });
});

test('says that the camera is off when the printer refuses the connection', async (t) => {
    const portInUse = await new Promise((resolve) => {
        const socket = net.connect(8080, '127.0.0.1', () => resolve(true));
        socket.on('error', () => resolve(false));
        socket.on('connect', () => socket.destroy());
    });
    if (portInUse) {
        t.skip('port 8080 is in use');
        return;
    }

    const result = await run('snapshot', path.join(folder, 'off.jpg'), '--printer', '127.0.0.1');
    assert.equal(result.exitCode, 1);
    assert.equal(result.json.error.code, 'camera_off');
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
    for (const args of [['status'], ['wait', '--timeout', '0.01']]) {
        const result = await run(...args);
        assert.equal(result.exitCode, 3, args.join(' '));
        assert.equal(result.json.error.code, 'unreachable');
    }
    await startStub({});
});

test('stops waiting when the printer reports a completed print', async () => {
    await stopStub();
    await startStub({ STUB_MACHINE_STATUS: 'BUILDING_COMPLETED' });
    const result = await run('wait', '--timeout', '0.05');
    assert.equal(result.exitCode, 0, result.stdout);
});
