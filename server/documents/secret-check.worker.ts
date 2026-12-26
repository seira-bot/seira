import { parentPort, workerData } from "node:worker_threads";

import { checkSecrets, type SecretCheck } from "./secret-check.ts";

parentPort?.postMessage(checkSecrets(workerData as SecretCheck));
