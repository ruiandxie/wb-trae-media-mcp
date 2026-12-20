// Runs inside WorkBuddy's own Electron binary (ELECTRON_RUN_AS_NODE=1) and prints the build
// key payload of the native `electron_browser_workbuddy_storage` binding as JSON on stdout.
// It is the only way to obtain the key that protects ~/.workbuddy/auth/*.info; nothing else
// is executed from the vendor app. Output goes to the parent process over a pipe and is never
// written to disk by this project.
"use strict";
const binding = process._linkedBinding("electron_browser_workbuddy_storage");
const payload = binding.loggerGet();
process.stdout.write(typeof payload === "string" ? payload : JSON.stringify(payload));
