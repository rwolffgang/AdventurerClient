import { GcodeToGx } from '../printerSdk/gcodeToGx';

/** The area a print covers, in millimetres. */
export interface Extents {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    maxZ: number;
}

export interface GcodeInfo {
    /** The printer the file was sliced for, when the slicer wrote it down. */
    slicedFor: string | null;
    printTimeSeconds: number | null;
    filamentMetres: number | null;
    nozzleTemperature: number | null;
    bedTemperature: number | null;
    /** Whether the file has arc moves (G2, G3), which the firmware doesn't know. */
    arcs: boolean;
    /** Null when the file extrudes nothing. */
    extents: Extents | null;
}

/**
 * Reads what a .gcode or .gx file is going to do.
 */
export function ReadGcodeInfo(fileBytes: Buffer): GcodeInfo {
    const gx = GcodeToGx.Convert(fileBytes);
    const text = gx.toString('latin1', gx.readUInt32LE(0x14));

    return {
        slicedFor: text.match(/^;TARGET_MACHINE\.NAME:(.+)$/m)?.[1].trim() ?? null,
        printTimeSeconds: gx.readUInt32LE(0x1c) || null,
        filamentMetres: gx.readUInt32LE(0x20) / 100 || null,
        nozzleTemperature: ReadHighestTemperature(text, /^M10[49]\b[^;\n]*?S(\d+)/gm),
        bedTemperature: ReadHighestTemperature(text, /^M1[49]0\b[^;\n]*?S(\d+)/gm),
        arcs: /^G0*[23]\b/m.test(text),
        extents: ReadExtents(text),
    };
}

/**
 * Whether a print stays inside the build volume. The Adventurer's origin is in
 * the middle of the bed.
 */
export function FitsBuildVolume(extents: Extents, volume: { X: number, Y: number, Z: number }): boolean {
    return extents.minX >= -volume.X / 2 && extents.maxX <= volume.X / 2
        && extents.minY >= -volume.Y / 2 && extents.maxY <= volume.Y / 2
        && extents.maxZ <= volume.Z;
}

function ReadHighestTemperature(text: string, command: RegExp): number | null {
    let highest = 0;
    for (let match = command.exec(text); match != null; match = command.exec(text)) {
        highest = Math.max(highest, parseInt(match[1], 10));
    }

    return highest || null;
}

/**
 * Measures the moves that put down filament.
 */
function ReadExtents(text: string): Extents | null {
    const position: { [axis: string]: number } = { X: 0, Y: 0, Z: 0, E: 0 };
    const extents: Extents = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, maxZ: 0 };
    let relativeMoves = false;
    let relativeExtrusion = false;

    for (const line of text.split('\n')) {
        // Some programs write G01 instead of G1.
        const command = line.match(/^[GM]\d+/)?.[0].replace(/^([GM])0+(?=\d)/, '$1');
        if (command === 'M82' || command === 'M83') {
            relativeExtrusion = command === 'M83';
            continue;
        }
        if (command === 'G90' || command === 'G91') {
            relativeMoves = command === 'G91';
            continue;
        }
        if (command !== 'G0' && command !== 'G1' && command !== 'G92') {
            continue;
        }

        const start = { ...position };
        for (const word of line.split(';')[0].match(/[XYZE]-?\d*\.?\d+/g) ?? []) {
            const axis = word[0];
            const relative = command !== 'G92' && (relativeMoves || (axis === 'E' && relativeExtrusion));
            position[axis] = (relative ? start[axis] : 0) + parseFloat(word.slice(1));
        }

        if (command === 'G92' || position.E <= start.E || (position.X === start.X && position.Y === start.Y)) {
            continue;
        }

        extents.minX = Math.min(extents.minX, start.X, position.X);
        extents.maxX = Math.max(extents.maxX, start.X, position.X);
        extents.minY = Math.min(extents.minY, start.Y, position.Y);
        extents.maxY = Math.max(extents.maxY, start.Y, position.Y);
        extents.maxZ = Math.max(extents.maxZ, position.Z);
    }

    return extents.minX === Infinity ? null : extents;
}
