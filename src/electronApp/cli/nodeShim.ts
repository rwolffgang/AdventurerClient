import * as os from 'os';
import * as path from 'path';

/**
 * The printer SDK is written for the Electron window and loads Node.js modules
 * through window.require. This provides the same thing in plain Node.js. It has
 * to be imported before anything from the SDK.
 */

/**
 * The desktop app's data folder. The CLI writes to the same log file and keeps
 * its settings there.
 */
export const userDataPath = path.join(
    process.platform === 'win32'
        ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
        : process.platform === 'darwin'
            ? path.join(os.homedir(), 'Library', 'Application Support')
            : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'adventurerclient');

const substitutes: { [moduleName: string]: any } = {
    electron: {
        ipcRenderer: { sendSync: () => ({ version: '', userDataPath }) },
        webUtils: {},
    },
    // The CLI takes snapshots itself and never opens the live view.
    'mjpeg-camera': class { },
};

(globalThis as any).window = {
    require: (moduleName: string) => substitutes[moduleName] ?? require(moduleName),
};
