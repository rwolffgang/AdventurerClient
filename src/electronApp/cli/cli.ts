#!/usr/bin/env node
import './nodeShim';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { LastPrinter } from '../core/lastPrinter';
import { Printer } from '../printerSdk/printer';
import { PrinterCamera } from '../printerSdk/printerCamera';
import { PrinterTimeoutError } from '../printerSdk/printerResponseReader';
import { GetUnsupportedFileMessage, SanitizeUploadFileName } from '../printerSdk/printFiles';
import { FitsBuildVolume, ReadGcodeInfo } from './gcodeInfo';
import { ReadCameraFrameAsync } from './cameraSnapshot';

// Not in the bundled Node.js type definitions yet.
const { parseArgs } = require('util');

const helpText = `adventurer - control a FlashForge Adventurer 3D printer over the network

Usage: adventurer <command> [options]

Setup
  use <address>            Check the printer at this IP address and remember it

Look
  status                   State, temperatures, current file and progress
  info                     Model, firmware, serial number and build volume
  snapshot [file.jpg]      Save a camera picture (the camera is only on during a print)

Print
  check <file>             What a print file will do: size, time, filament, temperatures
  print <file>             Upload a .gcode, .g or .gx file and start printing it
  upload <file>            Upload a file without printing it
  print-stored <name>      Print a file already on the printer (the "storedAs" name)
  wait                     Wait until the current print has ended
  pause | resume | stop    Control the current print (stop works even if another app has control)

Other
  light <on|off>           Switch the enclosure light
  send <command>           Send a raw G-code or M-code command, e.g. send "M503"

Options
  --printer <address>      Printer to use (else ADVENTURER_PRINTER, else the last one
                           connected to, with "use" or in the desktop app)
  --wait                   With print and print-stored: also wait until the print has ended
  --timeout <minutes>      Give up waiting after this long (default: no limit)
  --help                   Show this help

Output
  stdout gets one JSON object: {"ok":true, ...} or {"ok":false,"error":{"code","message"}}.
  Progress messages go to stderr.
  "state" is idle, printing, paused or busy.

Exit codes
  0 done   1 failed   2 wrong usage   3 printer unreachable   4 printer busy or in use   5 timed out

Before printing without a person nearby
  - 3D models (.stl, .3mf, ...) must be sliced for this printer first. print and upload
    refuse files that reach beyond the build volume.
  - "idle" doesn't mean the bed is empty: a finished part stays on it. The camera is
    off between prints, so ask someone to confirm that the bed is empty before every print.
  - After an error from print, run status before trying again: the print may have started.
  - A print that ended may have finished or been stopped at the printer. Ask someone to check.
`;

/** What each error code means for the exit code. Anything else exits with 1. */
const exitCodes: { [code: string]: number } = {
    usage: 2,
    unreachable: 3,
    busy: 4,
    in_use: 4,
    timeout: 5,
};

/** How long to wait for the printer to report that a print has started. */
const startConfirmationMilliseconds = 90000;

/**
 * How often to look whether the camera is on while waiting for a print to end.
 * Tests set a shorter time.
 */
const waitPollMilliseconds = parseInt(process.env.ADVENTURER_WAIT_POLL_MS || '', 10) || 60000;

/**
 * How often to ask for the status while waiting, with the camera on and off. The
 * printer doesn't cope with being asked every few seconds for hours: it has
 * refused new connections and has stopped answering during a print.
 */
const waitStatusMilliseconds = { cameraOn: 30 * 60000, cameraOff: 5 * 60000 };

/**
 * How long to wait before asking again for control of the printer. The first
 * time another command may just be finishing. The second time an app may have
 * gone without releasing control: the printer then frees itself after about
 * 15 s, but only if nobody asks in the meantime.
 */
const controlRetryDelaysMilliseconds = [2000, 20000];

/** How long the printer may be unreachable before waiting is given up. */
const waitOutageMilliseconds = 5 * 60000;

interface CliOptions {
    printer?: string;
    wait?: boolean;
    timeout?: string;
    help?: boolean;
}

interface PrinterState {
    state: 'idle' | 'printing' | 'paused' | 'busy';
    machineStatus: string;
    moveMode: string;
    file: string | null;
    light: boolean | null;
}

/**
 * An error with a code that scripts can act on.
 */
class CliError extends Error {
    constructor(public readonly Code: string, message: string) {
        super(message);
    }
}

function Delay(milliseconds: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function LogProgress(message: string): void {
    process.stderr.write(message + '\n');
}

/**
 * Finds the error code for an error from the SDK or the network.
 */
function GetErrorCode(error: any): string {
    if (error instanceof CliError) {
        return error.Code;
    }
    if (error instanceof PrinterTimeoutError) {
        return 'timeout';
    }

    const message = String(error?.message ?? error);
    if (message.includes('Printer control failed')) {
        return 'in_use';
    }
    if (/^E(CONN|HOST|NET|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE)/.test(error?.code ?? '')
        || /Could not reach the printer|connection to the printer was closed|connection lost/.test(message)) {
        return 'unreachable';
    }

    return 'failed';
}

function GetPrinterAddress(options: CliOptions): string {
    const address = options.printer || process.env.ADVENTURER_PRINTER || LastPrinter.Read();
    if (!address) {
        throw new CliError(
            'usage',
            'No printer set. Connect in the desktop app or run "adventurer use <address>" once, or pass --printer <address>.');
    }

    return address;
}

/**
 * Connects, runs an operation and disconnects again, so the printer is free
 * for other commands and for the desktop app in between.
 * @param takeOver Whether to go ahead even if another app has control.
 */
async function WithPrinterAsync<T>(
    address: string,
    operation: (printer: Printer) => Promise<T>,
    takeOver = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        const printer = new Printer(address);
        try {
            await printer.ConnectAsync(takeOver);
        } catch (error) {
            printer.Disconnect();
            if (GetErrorCode(error) === 'in_use' && attempt < controlRetryDelaysMilliseconds.length) {
                LogProgress('Another app has control of the printer, trying again');
                await Delay(controlRetryDelaysMilliseconds[attempt]);
                continue;
            }
            throw error;
        }

        try {
            const result = await operation(printer);
            await ReleaseControlAsync(printer);
            return result;
        } catch (error) {
            // After any other error the printer may still be taking in a file,
            // and the command would end up inside it.
            if (error instanceof CliError) {
                await ReleaseControlAsync(printer);
            }
            throw error;
        } finally {
            printer.Disconnect();
        }
    }
}

/**
 * Lets other apps use the printer again. The command itself is done by now, so
 * a failure doesn't matter: the printer frees itself after a while.
 */
async function ReleaseControlAsync(printer: Printer): Promise<void> {
    try {
        await printer.ReleaseControlAsync();
    } catch {
        // See above.
    }
}

async function GetStateAsync(printer: Printer): Promise<PrinterState> {
    const status = await printer.GetPrinterStatusAsync();

    let state: PrinterState['state'] = 'busy';
    if (status.MoveMode === 'PAUSED') {
        state = 'paused';
    } else if (status.MachineStatus === 'BUILDING_FROM_SD') {
        state = 'printing';
    } else if (status.MachineStatus === 'READY') {
        state = 'idle';
    }

    return {
        state,
        machineStatus: status.MachineStatus,
        moveMode: status.MoveMode,
        file: status.CurrentFile || null,
        light: status.LightOn,
    };
}

/**
 * Print progress in percent, or null when nothing is printing or the printer
 * doesn't say.
 */
async function GetProgressAsync(printer: Printer, state: PrinterState): Promise<number | null> {
    if (state.state !== 'printing' && state.state !== 'paused') {
        return null;
    }

    try {
        return await printer.GetPrintProgressAsync();
    } catch {
        return null;
    }
}

/**
 * Refuses to go on unless the printer is idle. Uploading or starting a file
 * would disturb a running print.
 */
async function RequireIdleAsync(printer: Printer): Promise<void> {
    const state = await GetStateAsync(printer);
    if (state.state !== 'idle') {
        throw new CliError(
            'busy',
            'The printer is ' + state.state + (state.file ? ' (' + state.file + ')' : '') + '. Nothing was sent.');
    }
}

/**
 * Checks that a local file can be sent to the printer and returns its path.
 */
function RequirePrintFile(fileArgument: string): string {
    const filePath = path.resolve(fileArgument);

    const unsupportedFileMessage = GetUnsupportedFileMessage(filePath);
    if (unsupportedFileMessage != null) {
        throw new CliError('unsupported_file', unsupportedFileMessage);
    }

    const stat = fs.statSync(filePath, { throwIfNoEntry: false } as any) as fs.Stats | undefined;
    if (!stat?.isFile()) {
        throw new CliError('file_not_found', 'No such file: ' + filePath);
    }
    if (stat.size === 0) {
        throw new CliError('unsupported_file', 'The file is empty: ' + filePath);
    }

    RequireSingleLine(path.basename(filePath));
    return filePath;
}

/**
 * A line break would end the command and start another one on the printer.
 */
function RequireSingleLine(text: string): string {
    if (/[\x00-\x1f]/.test(text)) {
        throw new CliError('usage', 'Line breaks and control characters are not allowed: ' + JSON.stringify(text));
    }

    return text;
}

/**
 * Refuses a file that would print outside the build volume. Slicers don't
 * always notice, and G-code for another printer usually gives itself away here.
 */
async function RequireFitAsync(printer: Printer, filePath: string): Promise<void> {
    const { arcs, extents } = ReadGcodeInfo(fs.readFileSync(filePath));
    if (arcs) {
        throw new CliError(
            'unsupported_file',
            'The file contains arc moves (G2, G3), which the printer doesn\'t know. Slice it again without arc fitting.');
    }
    if (extents == null) {
        throw new CliError('unsupported_file', 'The file contains no printing moves: ' + filePath);
    }

    const volume = (await printer.GetFirmwareVersionAsync()).BuildVolume;
    if (volume && !FitsBuildVolume(extents, volume)) {
        throw new CliError(
            'does_not_fit',
            'The print covers X ' + extents.minX + ' to ' + extents.maxX + ', Y ' + extents.minY + ' to '
            + extents.maxY + ', Z up to ' + extents.maxZ + ' mm. The printer has X ±' + volume.X / 2 + ', Y ±'
            + volume.Y / 2 + ', Z ' + volume.Z + ' mm. Nothing was sent.');
    }
}

/**
 * Uploads a file and returns the name it is stored under.
 */
async function UploadAsync(printer: Printer, filePath: string): Promise<string> {
    await RequireFitAsync(printer, filePath);

    const storedAs = SanitizeUploadFileName(path.parse(filePath).name);
    const transfer = printer.StoreFileAsync(filePath, storedAs);

    let lastReported = -1;
    transfer.Progress.Register(value => {
        const percent = Math.floor(value * 10) * 10;
        if (percent > lastReported) {
            lastReported = percent;
            LogProgress(percent === 100 ? 'Uploaded, the printer is saving the file' : 'Uploading: ' + percent + ' %');
        }
    });

    await transfer.Promise;
    return storedAs;
}

/**
 * Starts a stored file and waits until the printer reports that it is printing.
 */
async function StartPrintAsync(printer: Printer, storedAs: string, fileSizeBytes?: number): Promise<void> {
    LogProgress('Starting ' + storedAs);
    await printer.PrintFileAsync(storedAs, fileSizeBytes);

    const deadline = Date.now() + startConfirmationMilliseconds;
    while (Date.now() < deadline) {
        try {
            const state = await GetStateAsync(printer);
            if (state.state !== 'idle') {
                return;
            }
        } catch (error) {
            // The printer goes quiet for 10-15 s while it starts a print.
            if (!(error instanceof PrinterTimeoutError) || !printer.IsConnected) {
                throw new CliError(
                    'start_unconfirmed',
                    'The connection was lost right after starting the print. Run "adventurer status" before trying again.');
            }
        }
        await Delay(1000);
    }

    throw new CliError(
        'start_unconfirmed',
        'The printer accepted the file but doesn\'t report that it is printing. '
        + 'Run "adventurer status" before trying again.');
}

/**
 * Parses --timeout into a point in time.
 */
function GetWaitDeadline(options: CliOptions): number {
    if (options.timeout == null) {
        return Infinity;
    }

    const minutes = Number(options.timeout);
    if (!(minutes > 0)) {
        throw new CliError('usage', '--timeout needs a number of minutes');
    }

    return Date.now() + minutes * 60000;
}

/**
 * Whether the camera is on, which it only is during a print. Finds out by
 * connecting to it, so the part of the printer that takes commands isn't involved.
 */
function IsCameraOnAsync(address: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const { hostname, port } = new URL(new PrinterCamera(address).GetStreamAddress());
        const socket = net.connect(parseInt(port, 10), hostname);
        socket.setTimeout(8000, () => socket.destroy(new Error('Could not reach the printer at ' + address + ' (timed out).')));
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('error', (error: any) => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
    });
}

/**
 * Waits until nothing is printing any more. Watches the camera and asks for the
 * status only at the start, when the camera is off and once in a while.
 */
async function WaitForPrintEndAsync(address: string, deadline: number): Promise<object> {
    let file: string | null = null;
    let sawPrint = false;
    let cameraOn = false;
    let nextStatusAt = 0;
    let lastContactAt = Date.now();
    let lastError: any = null;

    for (;;) {
        try {
            const cameraWasOn = cameraOn;
            cameraOn = false;
            cameraOn = await IsCameraOnAsync(address);
            if (cameraOn) {
                sawPrint = true;
                lastContactAt = Date.now();
                lastError = null;
            } else if (cameraWasOn) {
                nextStatusAt = 0;
            }

            if (Date.now() >= nextStatusAt) {
                const { state, progress } = await WithPrinterAsync(address, async printer => {
                    const current = await GetStateAsync(printer);
                    return { state: current, progress: await GetProgressAsync(printer, current) };
                });
                lastContactAt = Date.now();
                lastError = null;

                // Finished prints can stay "completed" until someone confirms them at the printer.
                if (state.state === 'idle' || state.machineStatus === 'BUILDING_COMPLETED') {
                    return { state: state.state, wasPrinting: sawPrint, file };
                }

                sawPrint = true;
                file = state.file ?? file;
                nextStatusAt = Date.now() + (cameraOn ? waitStatusMilliseconds.cameraOn : waitStatusMilliseconds.cameraOff);
                LogProgress(state.state + (progress == null ? '' : ': ' + progress + ' %'));
            }
        } catch (error) {
            LogProgress('No answer from the printer: ' + error.message);
            if (cameraOn) {
                // It is still printing, so the status can wait.
                nextStatusAt = Date.now() + waitStatusMilliseconds.cameraOff;
            } else {
                lastError = error;
                if (Date.now() - lastContactAt > waitOutageMilliseconds) {
                    throw sawPrint && GetErrorCode(error) === 'timeout'
                        ? new CliError('timeout', 'The camera went off and the printer doesn\'t answer. It may be frozen, so someone should look at it.')
                        : error;
                }
            }
        }

        if (Date.now() >= deadline) {
            if (lastError != null) {
                throw lastError;
            }
            throw new CliError('timeout', 'The print is still running. Waiting stopped, the print continues.');
        }
        await Delay(Math.max(0, Math.min(waitPollMilliseconds, deadline - Date.now())));
    }
}

/**
 * Prints a file: uploads it first unless it is already on the printer.
 */
async function PrintAsync(
    options: CliOptions,
    prepare: (printer: Printer) => Promise<{ storedAs: string, fileSizeBytes?: number }>): Promise<object> {
    const address = GetPrinterAddress(options);
    // Check the option now rather than after the upload.
    GetWaitDeadline(options);

    const storedAs = await WithPrinterAsync(address, async printer => {
        await RequireIdleAsync(printer);
        const file = await prepare(printer);
        await StartPrintAsync(printer, file.storedAs, file.fileSizeBytes);
        return file.storedAs;
    });

    if (!options.wait) {
        return { state: 'printing', storedAs };
    }

    LogProgress('Print started');
    return { storedAs, ...await WaitForPrintEndAsync(address, GetWaitDeadline(options)), wasPrinting: true };
}

type Command = {
    /** The names of the arguments; optional ones end in "?". */
    arguments: string[];
    run: (argument: string | undefined, options: CliOptions) => Promise<object>;
};

const commands: { [name: string]: Command } = {
    use: {
        arguments: ['address'],
        run: async address => {
            const info = await WithPrinterAsync(address, printer => printer.GetFirmwareVersionAsync());
            LastPrinter.Save(address);
            return { printer: address, model: info.MachineType, name: info.MachineName };
        },
    },
    status: {
        arguments: [],
        run: (_, options) => {
            const address = GetPrinterAddress(options);
            return WithPrinterAsync(address, async printer => {
                const state = await GetStateAsync(printer);
                const progress = await GetProgressAsync(printer, state);
                const temperature = await printer.GetTemperatureAsync();
                return {
                    printer: address,
                    ...state,
                    progress,
                    nozzle: { current: temperature.Tool0Temp, target: temperature.Tool0TargetTemp },
                    bed: { current: temperature.BuildPlateTemp, target: temperature.BuildPlateTargetTemp },
                };
            });
        },
    },
    info: {
        arguments: [],
        run: (_, options) => {
            const address = GetPrinterAddress(options);
            return WithPrinterAsync(address, async printer => {
                const info = await printer.GetFirmwareVersionAsync();
                return {
                    printer: address,
                    model: info.MachineType,
                    name: info.MachineName,
                    firmware: info.FirmwareVersion,
                    serialNumber: info.SerialNumber,
                    buildVolume: info.BuildVolume
                        ? { x: info.BuildVolume.X, y: info.BuildVolume.Y, z: info.BuildVolume.Z }
                        : null,
                };
            });
        },
    },
    snapshot: {
        arguments: ['file.jpg?'],
        run: async (file, options) => {
            const camera = new Printer(GetPrinterAddress(options)).PrinterCamera;
            const filePath = path.resolve(
                file ?? 'printer-' + new Date().toISOString().slice(0, 19).replace(/:/g, '-') + '.jpg');
            const frame = await ReadCameraFrameAsync(camera.GetStreamAddress()).catch(error => {
                // The printer is there but nothing listens on the camera port.
                if (error.code === 'ECONNREFUSED') {
                    throw new CliError('camera_off', 'The camera is off. The printer only turns it on during a print.');
                }
                throw error;
            });
            fs.writeFileSync(filePath, frame);
            return { file: filePath };
        },
    },
    check: {
        arguments: ['file'],
        run: async file => {
            const filePath = RequirePrintFile(file);
            return { file: filePath, ...ReadGcodeInfo(fs.readFileSync(filePath)) };
        },
    },
    print: {
        arguments: ['file'],
        run: async (file, options) => {
            const filePath = RequirePrintFile(file);
            return PrintAsync(options, async printer => ({
                storedAs: await UploadAsync(printer, filePath),
                fileSizeBytes: fs.statSync(filePath).size,
            }));
        },
    },
    upload: {
        arguments: ['file'],
        run: async (file, options) => {
            const filePath = RequirePrintFile(file);
            return WithPrinterAsync(GetPrinterAddress(options), async printer => {
                await RequireIdleAsync(printer);
                return { storedAs: await UploadAsync(printer, filePath) };
            });
        },
    },
    'print-stored': {
        arguments: ['name'],
        run: async (name, options) => {
            RequireSingleLine(name);
            try {
                return await PrintAsync(options, async () => ({ storedAs: name }));
            } catch (error) {
                if (String(error?.message).includes('file size 0')) {
                    throw new CliError('file_not_found', 'The printer has no usable file named "' + name + '"');
                }
                throw error;
            }
        },
    },
    wait: {
        arguments: [],
        run: async (_, options) => WaitForPrintEndAsync(GetPrinterAddress(options), GetWaitDeadline(options)),
    },
    pause: {
        arguments: [],
        run: (_, options) => WithPrinterAsync(GetPrinterAddress(options), async printer => {
            const state = await GetStateAsync(printer);
            if (state.state !== 'printing') {
                throw new CliError('not_printing', 'Nothing to pause: the printer is ' + state.state);
            }
            await printer.PausePrintingAsync();
            return {};
        }),
    },
    resume: {
        arguments: [],
        run: (_, options) => WithPrinterAsync(GetPrinterAddress(options), async printer => {
            const state = await GetStateAsync(printer);
            if (state.state !== 'paused') {
                throw new CliError('not_paused', 'Nothing to resume: the printer is ' + state.state);
            }
            await printer.ResumePrintingAsync();
            return {};
        }),
    },
    stop: {
        arguments: [],
        // Always sent, whatever state the printer reports and whoever has control.
        run: (_, options) => WithPrinterAsync(GetPrinterAddress(options), async printer => {
            await printer.StopPrintingAsync();
            return {};
        }, true),
    },
    light: {
        arguments: ['on|off'],
        run: async (value, options) => {
            if (value !== 'on' && value !== 'off') {
                throw new CliError('usage', 'Use "light on" or "light off"');
            }
            await WithPrinterAsync(GetPrinterAddress(options), printer => printer.SetLightAsync(value === 'on'));
            return { light: value === 'on' };
        },
    },
    send: {
        arguments: ['command'],
        run: async (command, options) => {
            const text = RequireSingleLine(command.trim().replace(/^~/, ''));
            if (!/^[MG]\d+/i.test(text)) {
                throw new CliError('usage', 'The command must start with an M-code or G-code such as M503');
            }
            return {
                response: await WithPrinterAsync(
                    GetPrinterAddress(options),
                    printer => printer.SendDebugCommandAsync(text)),
            };
        },
    },
};

/**
 * Runs the command line and returns its result, or null if help was shown.
 */
async function RunAsync(commandLine: string[]): Promise<object | null> {
    let options: CliOptions;
    let positionals: string[];
    try {
        ({ values: options, positionals } = parseArgs({
            args: commandLine,
            allowPositionals: true,
            options: {
                printer: { type: 'string' },
                wait: { type: 'boolean' },
                timeout: { type: 'string' },
                help: { type: 'boolean', short: 'h' },
            },
        }));
    } catch (error) {
        throw new CliError('usage', error.message);
    }

    const [name, ...commandArguments] = positionals;
    if (options.help || name == null || name === 'help') {
        process.stdout.write(helpText);
        return null;
    }

    if (!Object.prototype.hasOwnProperty.call(commands, name)) {
        throw new CliError('usage', 'Unknown command "' + name + '". Run "adventurer --help".');
    }

    const command = commands[name];
    const requiredCount = command.arguments.filter(argument => !argument.endsWith('?')).length;
    if (commandArguments.length < requiredCount || commandArguments.length > command.arguments.length) {
        throw new CliError(
            'usage',
            'Usage: adventurer ' + [name, ...command.arguments.map(argument => '<' + argument + '>')].join(' ')
            + ' (put quotes around names with spaces)');
    }

    return command.run(commandArguments[0], options);
}

RunAsync(process.argv.slice(2)).then(
    result => {
        if (result != null) {
            process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + '\n');
        }
    },
    error => {
        const code = GetErrorCode(error);
        const message = error?.message || String(error);
        process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }, null, 2) + '\n');
        process.exitCode = exitCodes[code] ?? 1;
    });
