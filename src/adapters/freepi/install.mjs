#!/usr/bin/env node
// Kept for old instructions. Same as: supervised-computer-use install freepi
import { install, report } from "../../install/index.ts"

const projectDir = process.cwd()
const result = install({ target: "freepi", projectDir })
console.log(report("freepi", projectDir, result))
if (result.manual.length) process.exitCode = 1
