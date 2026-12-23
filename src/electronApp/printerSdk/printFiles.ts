const path = window.require('path');

/** Sliced print files the printer accepts (all are uploaded as .gx). */
const printableExtensions = ['.gcode', '.g', '.gx'];

/** 3D model formats that have to be sliced before they can be printed. */
const modelExtensions = ['.stl', '.3mf', '.obj', '.amf', '.step', '.stp'];

/**
 * Builds a printer-safe upload file name. Names that look like G-code commands
 * (for example "M92 Grip") can confuse the firmware during M28/M29.
 * Other names keep their original spelling, including spaces.
 */
export function SanitizeUploadFileName(baseName: string): string {
    if (/^M\d/i.test(baseName)) {
        const name = baseName.replace(/\s+/g, '_').replace(/[^\w.-]/g, '_');
        return 'file_' + name + '.gx';
    }

    return baseName + '.gx';
}

/**
 * Explains why a file cannot be sent to the printer, or returns null if it can.
 */
export function GetUnsupportedFileMessage(filePath: string): string | null {
    const extension = path.extname(filePath).toLowerCase();
    if (printableExtensions.includes(extension)) {
        return null;
    }

    const displayName = path.basename(filePath);
    if (modelExtensions.includes(extension)) {
        return '"' + displayName + '" is a 3D model, not a print file. '
            + 'Slice it in Cura first, then print the .gcode file.';
    }

    return '"' + displayName + '" can\'t be printed. '
        + 'Only sliced .gcode, .g and .gx files can be sent to the printer.';
}
