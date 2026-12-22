/**
 * ESM bridge for MYRAA AI SUPER BRAIN's existing `server.mjs` (Node.js `http.createServer()`).
 *
 * Works seamlessly even when the SAKIB TypeScript modules are compiled to CommonJS in `dist/`.
 * Import directly from your existing `server.mjs`:
 *
 *   import {
 *     getSakibHealthMetadata,
 *     isSakibProtectedPath,
 *     handleSakibPublicRequest,
 *     handleSakibProtectedRequest,
 *   } from "./sakib/sakibHttpBridge.mjs";
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// In this repo layout: backend/src/sakibHttpBridge.mjs -> backend/dist/sakibHttpHandler.js
// When copied into myraa-super-brain-backend (e.g. src/sakib/sakibHttpBridge.mjs),
// update this path to match your compiled tsconfig outDir (e.g. "../../dist/sakib/sakibHttpHandler.js").
const sakibHttp = require("../dist/sakibHttpHandler.js");

export const getSakibHealthMetadata = sakibHttp.getSakibHealthMetadata;
export const getProviderDiagnostics = sakibHttp.getProviderDiagnostics;
export const isSakibProtectedPath = sakibHttp.isSakibProtectedPath;
export const handleSakibPublicRequest = sakibHttp.handleSakibPublicRequest;
export const handleSakibProtectedRequest = sakibHttp.handleSakibProtectedRequest;
