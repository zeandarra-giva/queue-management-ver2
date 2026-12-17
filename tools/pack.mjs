// Package Scope QM for the team share: only what people run, nothing from development.
//   node tools/pack.mjs [outDir]          (default: dist/Scope QM)
//
// Writes:
//   start.bat                 the one file people double-click
//   app\                      index.html, css, js, fonts, server.ps1
//   data\roster.example.json  a sample roster; data\ itself is never touched again
//
// The team folder already has a data\ with the real roster and events: when updating,
// copy start.bat and app\ over and leave data\ alone. Mac only, like every tool here.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.resolve(process.argv[2] || path.join(repo, 'dist', 'Scope QM'))

if (out === repo || repo.startsWith(out + path.sep)) {
  console.error(`Refusing to write into ${out}: it would replace the repo.`)
  process.exit(1)
}

// Start clean, so a file deleted from app/ doesn't linger in the package.
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'data'), { recursive: true })

const skip = (name) => name === '.DS_Store' || name === 'Thumbs.db'
fs.cpSync(path.join(repo, 'app'), path.join(out, 'app'), {
  recursive: true,
  filter: (src) => !skip(path.basename(src)),
})
fs.copyFileSync(path.join(repo, 'start.bat'), path.join(out, 'start.bat'))
fs.copyFileSync(path.join(repo, 'data', 'roster.example.json'), path.join(out, 'data', 'roster.example.json'))

let files = 0
const count = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) count(path.join(dir, e.name))
    else files++
  }
}
count(out)
console.log(`Packed ${files} files into ${out}`)
console.log('New team folder: copy it all, then copy data\\roster.example.json to data\\roster.json and fill in the team.')
console.log('Updating: copy start.bat and app\\ over the team folder. Never replace data\\.')
