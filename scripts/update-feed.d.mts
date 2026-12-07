/**
 * Types for update-feed.mjs, plain JavaScript for the same reason as
 * verify-package.mjs: CI runs it with a bare `node` and no build step.
 */

export function uploadName(file: string): string;
export function sha512(file: string): string;
export function updateFeed(version: string, files: string[], releaseDate?: Date): string;
