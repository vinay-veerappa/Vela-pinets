// Worker-only entry point for hosts that run Pine exclusively off the main thread.
// Carries NO runtime `pinets` import (the worker bundles its own inlined copy),
// preventing hosts from bundling a second ~850 KB PineTS copy on the main thread.
export { PineWorkerEngine } from './pinets-worker/PineWorkerEngine';
export type { PineWorkerOptions } from './pinets-worker/PineWorkerEngine';
export type { PropsVisibility, PropsFilter, PineLibraryResolver, PineLibraryImport } from './pinets/runtime';
export type { FootprintSource, FootprintBar, FootprintLevel, FootprintRange } from './pinets/footprints';
