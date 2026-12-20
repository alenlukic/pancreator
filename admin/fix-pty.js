import { chmodSync, existsSync } from 'node:fs'

const helper = `node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`

// The macOS prebuild in node-pty 1.1 ships its spawn helper without +x.
if (process.platform === 'darwin' && existsSync(helper)) {
  chmodSync(helper, 0o755)
}
