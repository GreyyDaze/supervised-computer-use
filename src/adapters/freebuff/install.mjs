#!/usr/bin/env node
// Kept for old instructions. Same as: supervised-computer-use install freebuff
import { install, report } from "../../install/index.ts"

const projectDir = process.cwd()
const result = install({ target: "freebuff", projectDir })
console.log(report("freebuff", projectDir, result))
if (result.manual.length) process.exitCode = 1
