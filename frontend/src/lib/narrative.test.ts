import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('loads the prerender narrative as a standalone Node ES module', () => {
  const source = readFileSync('src/lib/narrative.ts', 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  const result = execFileSync(process.execPath, ['--input-type=module', '-'], {
    cwd: tmpdir(),
    input: `${outputText}\nconsole.log(typeof buildNarrative)\n`,
    encoding: 'utf8',
  })
  expect(result.trim()).toBe('function')
})
