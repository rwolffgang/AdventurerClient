// Checks the cold-bed correction of the compiled printer SDK. Start it from src/
// with "npm run test:cli", which builds cliDist first.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { TemperatureResponse } = require(path.join(__dirname, '..', 'src', 'cliDist', 'printerSdk', 'entities', 'temperatureResponse.js'));

const read = (line) => new TemperatureResponse(['CMD M105 Received.', line, 'ok']);

test('a cold printer shows the nozzle reading for the bed', () => {
    const t = read('T0:22/0 B:10/0');
    assert.equal(t.BuildPlateTemp, 22);
    assert.equal(t.Tool0Temp, 22);
});

test('a nozzle cooling after a print leaves the bed reading alone', () => {
    const t = read('T0:145/0 B:48/0');
    assert.equal(t.BuildPlateTemp, 48);
});

test('a heating nozzle leaves the bed reading alone', () => {
    const t = read('T0:35/210 B:10/0');
    assert.equal(t.BuildPlateTemp, 10);
});

test('a heated bed is never corrected', () => {
    const t = read('T0:25/0 B:12/60');
    assert.equal(t.BuildPlateTemp, 12);
});

test('a bed warmer than the nozzle is kept', () => {
    const t = read('T0:30/0 B:38/0');
    assert.equal(t.BuildPlateTemp, 38);
});

test('the older format with spaces is read', () => {
    const t = read('T0:25 /250 B:17/150');
    assert.equal(t.Tool0Temp, 25);
    assert.equal(t.Tool0TargetTemp, 250);
    assert.equal(t.BuildPlateTemp, 17);
    assert.equal(t.BuildPlateTargetTemp, 150);
});
