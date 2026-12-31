// Draws one stretch of a video. See renderSplit in renderer.mjs.
import { parentPort, workerData } from 'node:worker_threads';
import { renderProjectVideo } from './renderer.mjs';

parentPort.postMessage(await renderProjectVideo(workerData));
