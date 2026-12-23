import * as http from 'http';

const snapshotTimeoutMilliseconds = 15000;
const maximumFrameBytes = 10 * 1024 * 1024;

const jpegStart = Buffer.from([0xff, 0xd8]);
const jpegEnd = Buffer.from([0xff, 0xd9]);

/**
 * Reads the first complete JPEG frame from an MJPEG stream.
 * @param streamAddress The URL of the stream.
 */
export function ReadCameraFrameAsync(streamAddress: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
        let received = Buffer.alloc(0);

        const finish = (error: Error | null, frame?: Buffer) => {
            clearTimeout(timer);
            request.destroy();
            if (error) {
                reject(error);
            } else {
                resolve(frame);
            }
        };

        const request = http.get(streamAddress, response => {
            if (response.statusCode !== 200) {
                finish(new Error('The camera answered with HTTP ' + response.statusCode));
                return;
            }

            response.on('data', (data: Buffer) => {
                received = Buffer.concat([received, data]);
                const start = received.indexOf(jpegStart);
                const end = start === -1 ? -1 : received.indexOf(jpegEnd, start + 2);

                if (end !== -1) {
                    finish(null, received.subarray(start, end + 2));
                } else if (received.length > maximumFrameBytes) {
                    finish(new Error('The camera stream contains no JPEG image'));
                }
            });
            response.on('end', () => finish(new Error('The camera closed the stream before sending an image')));
            response.on('error', finish);
        });
        request.on('error', finish);

        const timer = setTimeout(
            () => finish(new Error('The camera didn\'t send an image in time')),
            snapshotTimeoutMilliseconds);
    });
}
