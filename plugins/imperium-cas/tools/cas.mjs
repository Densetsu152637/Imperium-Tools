#!/usr/bin/env node
// The computer algebra command: `node cas.mjs <function> '<expression>'`, `run`, `functions`, `setup`, `status`, `remove`.
import { main } from './cas/node/main.mjs';

process.exitCode = await main(process.argv.slice(2));
