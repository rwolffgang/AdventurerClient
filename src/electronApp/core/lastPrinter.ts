import { GetAppInfo } from './appInfo';

const fs = window.require('fs');
const path = window.require('path');

/**
 * The address of the last printer the app or the command line tool connected
 * to. It is kept in a file because the command line tool can't read the app's
 * local storage.
 */
export class LastPrinter {
    private static GetFilePath(): string {
        return path.join(GetAppInfo().userDataPath, 'last-printer.json');
    }

    /**
     * Remembers a printer.
     * @param address The address of the printer.
     */
    public static Save(address: string): void {
        const filePath = LastPrinter.GetFilePath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify({ printer: address }, null, 2) + '\n');
    }

    /**
     * Gets the remembered address, or undefined if there is none.
     */
    public static Read(): string | undefined {
        try {
            return JSON.parse(fs.readFileSync(LastPrinter.GetFilePath(), 'utf8')).printer;
        } catch {
            return undefined;
        }
    }
}
