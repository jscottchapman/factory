import fs from 'node:fs'
import path from 'node:path'
import type { Design } from './types.ts'

const PROMPTS_DIR = path.join(import.meta.dirname, '..', 'prompts')

// `{{#flag}}text{{/flag}}` keeps the text only when `flags[flag]` is true. A section whose tags sit on their own
// lines takes those lines with it, so a dropped step leaves no blank line behind.
export function renderPrompt(name: string, values: Record<string, string>, flags: Record<string, boolean> = {}): string {
  const template = fs.readFileSync(path.join(PROMPTS_DIR, `${name}.md`), 'utf8')
  const kept = template.replace(/\{\{#(\w+)\}\}(\n?)([\s\S]*?)\{\{\/\1\}\}\2/g, (_, flag: string, _newline: string, text: string) => {
    if (!(flag in flags)) throw new Error(`Prompt ${name} needs a value for ${flag}`)
    return flags[flag] ? text : ''
  })
  return kept.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in values)) throw new Error(`Prompt ${name} needs a value for ${key}`)
    return values[key]
  })
}

export function designValues(design: Design): Record<string, string> {
  return {
    design_dir: design.dir,
    design_files: design.files.map((file) => `\`${file}\``).join(', '),
  }
}
