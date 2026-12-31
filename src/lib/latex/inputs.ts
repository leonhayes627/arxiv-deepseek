import { argumentStart, readBraceGroup, readOptional, visibleSource } from './lex'

type Range = { start: number; end: number }
export type FileExists = ((target: string) => boolean | undefined) & { toggles?: ReadonlyMap<string, boolean> }
export interface FileInput extends Range {
  name: string
  target: string
  directory?: string
  dynamic: boolean
}

const inputCommand = /\\(input|include|subfile(?:include)?|(?:sub)?(?:import|inputfrom|includefrom)|InputIfFileExists)(?![A-Za-z@])/y
const imports = /(?:import|inputfrom|includefrom)$/
const computed = /[\\#{}]/
const maxPath = 4096

// A valid file argument is short. A run of unclosed input commands must
// not rescan the remainder of a paper for every opening brace.
function pathGroup(text: string, start: number) {
  if (text[start] !== '{') return
  const part = text.slice(start, start + maxPath + 2)
  const g = readBraceGroup(part, 0)!
  if (part[g.ce] === '}') return { cs: start + 1, ce: start + g.ce, end: start + g.end }
}

// Most definitions are disjoint. Index braces only after repeated nested
// queries have read the equivalent of three complete passes over this file.
// Input to this helper is visibleSource, so comments are already masked.
function groupReader(text: string) {
  let budget = text.length * 3
  let pairs: Uint32Array | undefined
  return (at: number) => {
    if (text[at] !== '{') return
    if (budget > 0) {
      const group = readBraceGroup(text, at)!
      budget -= group.end - at
      return text[group.ce] === '}' ? group : undefined
    }
    if (!pairs) {
      pairs = new Uint32Array(text.length)
      let top = -1
      for (const m of text.matchAll(/\\[\s\S]|[{}]/g)) {
        const pos = m.index!
        if (m[0] === '{') {
          pairs[pos] = top + 1
          top = pos
        } else if (m[0] === '}' && top >= 0) {
          const parent = pairs[top] - 1
          pairs[top] = pos
          top = parent
        }
      }
    }
    const ce = pairs[at]
    if (ce > at) return { cs: at + 1, ce, end: ce + 1 }
  }
}

function pathArgument(source: string, at: number, bare: boolean) {
  const start = argumentStart(source, at)
  const g = pathGroup(source, start)
  if (g) {
    const text = source.slice(g.cs, g.ce).replace(/%[^\n]*(?:\n[ \t]*)?/g, '').trim()
    return { value: text.replace(/^"([^"]*)"$/, '$1'), end: g.end }
  }
  if (!bare || source[start] === '{') return
  // TeX's primitive accepts \input file.tex and \input "a b.tex".
  const result = /^(?:"([^"\r\n]+)"|((?:\\[a-zA-Z@]+|[^\s\\%{}"])+))/.exec(source.slice(start, start + maxPath + 1))
  if (result && result[0].length <= maxPath) return { value: result[1] ?? result[2], end: start + result[0].length }
}

/** Read only the file arguments. The two branches of \InputIfFileExists
 * are ordinary document material, not part of the path token. */
export function readInput(source: string, at: number): FileInput | undefined {
  inputCommand.lastIndex = at
  const name = inputCommand.exec(source)?.[1]
  if (!name) return
  const two = imports.test(name)
  const start = inputCommand.lastIndex
  const first = pathArgument(source, two && source[start] === '*' ? start + 1 : start, name === 'input')
  if (!first) return
  const file = two ? pathArgument(source, first.end, false) : first
  if (!file?.value) return
  const directory = two ? first.value : undefined
  return { name, start: at, end: file.end, target: file.value, directory, dynamic: computed.test(first.value + file.value) }
}

type Definition = { name: string; body: string; end: number; args: number; inputs?: FileInput[] }
export type InputDefinitions = Map<string, Definition>

function definition(source: string, name: string, at: number, groupAt: ReturnType<typeof groupReader>): Definition | undefined {
  if (!/^(?:(?:[egx]?def)|newcommand|providecommand|renewcommand|DeclareRobustCommand|newenvironment|renewenvironment)$/.test(name)) return
  const environment = name.endsWith('environment')
  let pos = argumentStart(source, source[at] === '*' ? at + 1 : at)
  const group = pathGroup(source, pos)
  const command = group ? source.slice(group.cs, group.ce).trim() : /^\\[A-Za-z@]+/.exec(source.slice(pos, pos + 160))?.[0]
  if (!command) return
  pos = argumentStart(source, group?.end ?? pos + command.length)
  let args = 0
  if (name.endsWith('def')) {
    const parameters = /^(?:#[1-9]\s*)*/.exec(source.slice(pos, pos + 100))![0]
    args = parameters.match(/#/g)?.length ?? 0
    pos += parameters.length
  } else {
    const opt = readOptional(source, pos)
    if (opt !== null) {
      args = Number(source.slice(pos + 1, opt - 1))
      pos = argumentStart(source, opt)
      const defaultValue = readOptional(source, pos)
      if (defaultValue !== null) {
        pos = argumentStart(source, defaultValue)
        args = -1
      }
    }
  }
  const body = groupAt(pos)
  if (!body) return
  const closing = environment ? groupAt(argumentStart(source, body.end)) : null
  return { name: command.replace(/^\\/, ''), body: source.slice(body.cs, body.ce), end: closing?.end ?? body.end, args }
}

/** Source should already have comments and verbatim content masked.
 * Declarations are not executed at their definition site. In particular
 * several commands can share a matching \end supplied by another macro. */
export function declarationReader(source: string) {
  const groups = groupReader(source)
  return (name: string, at: number) => definition(source, name, at, groups)?.end
}

// Skip literal command names, not just the second half of an escaped slash.
function skipLiteral(text: string, name: string, at: number) {
  if (!/^(?:string|noexpand|newif)$/.test(name)) return at
  const p = argumentStart(text, at)
  return p + (/^\\(?:[A-Za-z@]+|.)/.exec(text.slice(p, p + 160))?.[0].length ?? 0)
}

// Two different literal digits can never compare equal. If separated
// by spaces, TeX actually compares the first digit to a space, also false.
// Never decide equal digits, computed tokens, or inline constructions.
const numericGuard = /\\ifx?[ \t]*\d[ \t]*\d/
function disabledDigitLine(text: string, start: number, end: number) {
  const pair = /^[ \t]*(\d)[ \t]*(\d)[ \t]*\r?\n/.exec(text.slice(end, end + 160))
  if (!pair || pair[1] === pair[2]) return false
  const line = text.lastIndexOf('\n', start - 1) + 1
  return !text.slice(line, start).trim() &&
    !/\\(?:unless|expandafter|noexpand)\s*$/.test(text.slice(Math.max(0, line - 256), line))
}

/** Preserve source offsets. Only a balanced, unambiguous conditional may
 * hide prose. A scanner must break a segment at each hidden range. */
function ranges(text: string, source: string, exists?: FileExists, exposed?: Range[]) {
  const hidden: Range[] = []
  const groupAt = groupReader(text)
  const stack: Array<{ start: number; end: number; yes?: boolean; other?: Range; uncertain?: boolean }> = []
  const commands = /\\([A-Za-z@]+|.)/g
  const skippedBranches: Range[] = []
  const digits = numericGuard.test(text) &&
    !/\\(?:catcode\b|(?:[egx]?def|let|(?:re)?newcommand)\s*\{?\s*\\ifx?(?![A-Za-z@]))/.test(text)
  let unless: Range | undefined
  for (let m; (m = commands.exec(text));) {
    const name = m[1]
    const start = m.index, end = commands.lastIndex
    while (skippedBranches.length && start >= skippedBranches.at(-1)!.start) {
      const skipped = skippedBranches.pop()!
      if (start < skipped.end) { commands.lastIndex = skipped.end; break }
    }
    if (commands.lastIndex !== end) continue
    const invert = unless && !text.slice(unless.end, start).trim() ? unless : undefined
    unless = name === 'unless' ? { start, end } : undefined
    const def = definition(text, name, end, groupAt)
    commands.lastIndex = def?.end ?? skipLiteral(text, name, end)
    if (commands.lastIndex !== end) continue
    if (name === 'iftoggle' && exists?.toggles?.size) {
      const flag = groupAt(argumentStart(text, end))
      if (!flag) continue
      const value = exists.toggles.get(text.slice(flag.cs, flag.ce))
      if (value === undefined) continue
      const yes = groupAt(argumentStart(text, flag.end))
      if (!yes) continue
      // A real blank line supplies a single \par token as the false
      // argument. A group in the next paragraph is independent. Inspect
      // original bytes here so a comment-only line cannot masquerade as \par.
      if (/^[ \t]*\r?\n[ \t]*\r?\n/.test(source.slice(yes.end, yes.end + 256))) {
        if (value) {
          hidden.push({ start, end: yes.cs }, { start: yes.ce, end: yes.end })
          exposed?.push({ start: yes.cs, end: yes.ce })
          commands.lastIndex = yes.cs
        } else {
          hidden.push({ start, end: yes.end })
          commands.lastIndex = yes.end
        }
        continue
      }
      const no = groupAt(argumentStart(text, yes.end))
      if (!no) continue
      // With no hidden content, leave the word boundaries of already
      // translated paragraphs alone. A template may select the exact
      // same float opener in both branches to share its placement.
      if (flag.cs === end + 1 && yes.cs === flag.end + 1) {
        if (!value && yes.ce === yes.cs) continue
        if (yes.ce - yes.cs < 128 && no.ce - no.cs < 128) {
          const body = text.slice(yes.cs, yes.ce).trim()
          if (/^\\begin\s*\{[\w*]+\}(?:\[[!htbpH ]+\])?$/.test(body) && body === text.slice(no.cs, no.ce).trim()) continue
        }
      }
      const chosen = value ? yes : no
      hidden.push({ start, end: chosen.cs }, { start: chosen.ce, end: no.end })
      commands.lastIndex = chosen.cs
      skippedBranches.push({ start: chosen.ce, end: no.end })
    } else if (/^if/.test(name) && !/^(?:ifthenelse|ifboolexpr|ifstrequal|ifblank|ifstrempty)$/.test(name)) {
      let yes = name === 'iftrue' ? true : name === 'iffalse' ? false : undefined
      if (invert && yes !== undefined) yes = !yes
      else if (!invert && !stack.length && digits && (name === 'ifx' || name === 'if') &&
               disabledDigitLine(text, start, end)) yes = false
      if (yes === undefined && stack.length) stack[stack.length - 1].uncertain = true
      stack.push({ start: invert?.start ?? start, end, yes })
    } else if (name === 'else' && stack.length) {
      const top = stack.at(-1)!
      if (top.other) top.uncertain = true
      top.other = { start, end }
    } else if (name === 'fi' && stack.length) {
      const top = stack.pop()!
      if (top.uncertain || top.yes === undefined) continue
      if (top.yes) {
        hidden.push({ start: top.start, end: top.end }, { start: top.other?.start ?? start, end })
      } else {
        hidden.push({ start: top.start, end: top.other?.end ?? end })
        if (top.other) hidden.push({ start, end })
      }
    } else if (name === 'endinput' && !stack.length) {
      // TeX finishes the current line before closing the current file.
      const line = text.indexOf('\n', end)
      hidden.push({ start, end })
      if (line >= 0) hidden.push({ start: line, end: text.length })
      break
    } else if (exists && (name === 'InputIfFileExists' || name === 'IfFileExists')) {
      const path = pathArgument(text, end, false)
      if (!path || computed.test(path.value)) continue
      const yes = groupAt(argumentStart(text, path.end))
      const no = yes ? groupAt(argumentStart(text, yes.end)) : null
      if (!yes || !no) continue
      const found = exists(path.value)
      if (found === undefined) continue
      const chosen = found ? yes : no
      const keep = name === 'InputIfFileExists' ? path.end : start
      hidden.push({ start: keep, end: chosen.cs }, { start: chosen.ce, end: no.end })
      commands.lastIndex = chosen.cs
      skippedBranches.push({ start: chosen.ce, end: no.end })
    }
  }
  const result: Range[] = []
  for (const r of hidden.sort((a, b) => a.start - b.start)) {
    const prev = result.at(-1)
    if (prev && r.start <= prev.end) prev.end = Math.max(prev.end, r.end)
    else if (r.end > r.start) result.push(r)
  }
  return result
}

export function inactiveRanges(source: string, exists?: FileExists, exposed?: Range[]) {
  if (!/\\(?:iftrue|iffalse|endinput|(?:Input)?IfFileExists)(?![A-Za-z@])/.test(source) &&
      !numericGuard.test(source) && !(exists?.toggles?.size && source.includes('\\iftoggle'))) return []
  return ranges(visibleSource(source), source, exists, exposed)
}

export function activeSource(source: string, exists?: FileExists) {
  const text = visibleSource(source)
  if (!/\\(?:iftrue|iffalse|endinput|(?:Input)?IfFileExists)(?![A-Za-z@])/.test(text) &&
      !numericGuard.test(text) && !(exists?.toggles?.size && text.includes('\\iftoggle'))) return text
  let pos = 0, result = ''
  for (const r of ranges(text, source, exists)) {
    result += text.slice(pos, r.start) + text.slice(r.start, r.end).replace(/[^\r\n]/g, ' ')
    pos = r.end
  }
  return result + text.slice(pos)
}

// Resolve only simple string definitions. Arbitrary TeX expansion is unsafe
// here. A genuinely computed input still needs the conservative fallback.
function boundedReplace(value: string, pattern: RegExp, lookup: (key: string) => string | undefined) {
  let size = value.length
  return value.replace(pattern, (whole, key) => {
    const replacement = lookup(key)
    if (replacement === undefined || size + replacement.length - whole.length > maxPath) return whole
    size += replacement.length - whole.length
    return replacement
  })
}

function resolveInput(file: FileInput, definitions: InputDefinitions): FileInput {
  if (!file.dynamic) return file
  function expand(value: string) {
    const expanded = new Set<string>()
    for (let depth = 0; depth < 6 && value.length <= maxPath && value.includes('\\'); depth++) {
      const names = new Set<string>()
      const next = boundedReplace(value, /\\([A-Za-z@]+)(?:\{\}|[ \t\r\n]+)?/g, key => {
        if (expanded.has(key)) return
        names.add(key)
        const def = definitions.get(key)
        return def && !def.args && /^[\w /\\.+-]{1,100}$/.test(def.body) ? def.body : undefined
      })
      for (const key of names) expanded.add(key)
      if (value === next) break
      value = next
    }
    return value
  }
  const target = expand(file.target)
  const directory = file.directory === undefined ? undefined : expand(file.directory)
  return { ...file, target, directory, dynamic: computed.test((directory ?? '') + target) }
}

// A parameterless float can define a local path builder inside the
// environment. Its escaped ##1 is the inner command's argument. Only
// recognise literal file-path templates. A dynamic caption, parameter
// of the outer macro or arbitrary nested code must remain opaque.
function fixedFloatText(body: string) {
  if (!/#[1-9]/.test(body)) return true
  const paths = /\\(?:re)?newcommand\s*\{\s*\\[A-Za-z]{1,64}\s*\}\s*\[\s*1\s*\]\s*\{[\w./-]{0,512}##1[\w./-]{0,96}\}/g
  return !/#[1-9]/.test(body.replace(paths, ''))
}

/** Some submissions store complete floats in a separate declarations
 * file. Expose only a parameterless, unambiguous definition followed by
 * a direct invocation in the document. An unused example must stay local. */
export function floatMacroEvents(file: string, source: string, exists?: FileExists) {
  const text = activeSource(source, exists)
  const groupAt = groupReader(text)
  const commands = /\\([A-Za-z@]+|.)|[{}]/g
  const result: { file: string; start: number; name: string; kind: 'definition' | 'other' | 'call' | 'document' }[] = []
  let braces = 0
  for (let m; (m = commands.exec(text));) {
    const start = m.index, end = commands.lastIndex, name = m[1]
    if (!name) { braces += m[0] === '{' ? 1 : -1; continue }
    const entry = definition(text, name, end, groupAt)
    if (entry) {
      const body = entry.body
      const literal = !braces && !entry.args && /^(?:newcommand|def|gdef)$/.test(name) &&
        body.length < 131072 && fixedFloatText(body) && /\\caption(?:of)?\b/.test(body) &&
        /^\s*(?:\\renewcommand\s*\{\\[A-Za-z]+\}\s*\{(?:[^{}]|\{[^{}]{0,48}\}){1,96}\}\s*){0,12}\\begin\s*\{(?:figure|table)\*?\}/.test(body) &&
        /\\end\s*\{(?:figure|table)\*?\}\s*$/.test(body)
      result.push({ file, start, name: entry.name, kind: literal ? 'definition' : 'other' })
      commands.lastIndex = entry.end
      continue
    }
    commands.lastIndex = skipLiteral(text, name, end)
    if (braces || commands.lastIndex !== end) continue
    if (name === 'begin' && /^\s*\{document\}/.test(text.slice(end, end + 48))) {
      result.push({ file, start, name, kind: 'document' })
    } else if (/^[A-Za-z]{2,64}$/.test(name) && /^[ \t]*(?:\{\})?[ \t]*(?:\r?\n|$)/.test(text.slice(end, end + 256)) &&
        /(?:^|\n)[ \t]*$/.test(text.slice(Math.max(0, start - 256), start))) {
      result.push({ file, start, name, kind: 'call' })
    }
    if (result.length > 16384) return []
  }
  return result
}

/** A generator lets definitions read from a preamble file take effect when
 * returning to its caller. Never visit the body of an unused macro. */
export function* inputEvents(source: string, definitions: InputDefinitions, exists?: FileExists): Generator<FileInput, number> {
  const text = activeSource(source, exists)
  const groupAt = groupReader(text)
  const commands = /\\([A-Za-z@]+|.)/g
  const used = new Set<Definition>()
  let budget = Math.max(65536, text.length * 16)
  for (let m; (m = commands.exec(text));) {
    const name = m[1]
    const start = m.index, end = commands.lastIndex
    if (name === 'end' && /^\s*\{document\}/.test(text.slice(end, end + 64))) return start
    const def = definition(text, name, end, groupAt)
    if (def) {
      if (name !== 'providecommand' || !definitions.has(def.name)) definitions.set(def.name, def)
      commands.lastIndex = def.end
      continue
    }
    commands.lastIndex = skipLiteral(text, name, end)
    if (commands.lastIndex !== end) continue
    if (name === 'includeonly') {
      const group = groupAt(argumentStart(text, end))
      if (group && text[group.ce] === '}') {
        const target = text.slice(group.cs, group.ce)
        yield resolveInput({ name, start, end: group.end, target, dynamic: computed.test(target) }, definitions)
        commands.lastIndex = group.end
      }
      continue
    }
    const input = readInput(text, start)
    if (input) {
      yield resolveInput(input, definitions)
      commands.lastIndex = input.end
      continue
    }
    const macro = definitions.get(name)
    if (!macro || used.has(macro)) continue
    // Parse each macro's file arguments once, then substitute into those
    // paths alone. Never materialize the expanded body of a macro.
    if (!macro.inputs) {
      macro.inputs = []
      const body = activeSource(macro.body)
      for (const ref of body.matchAll(/\\(?:[A-Za-z@]+|.)/g)) {
        const item = readInput(body, ref.index!)
        if (item) macro.inputs.push(item)
      }
    }
    if (macro.inputs.every(ref => !ref.dynamic)) used.add(macro)
    if (!macro.inputs.length) continue
    const args: string[] = []
    let pos = end
    while (args.length < Math.min(9, macro.args)) {
      const arg = pathGroup(text, argumentStart(text, pos))
      if (!arg) break
      args.push(text.slice(arg.cs, arg.ce))
      pos = arg.end
    }
    const substitute = (value: string) => boundedReplace(value, /#([1-9])/g, n => args[Number(n) - 1])
    for (const ref of macro.inputs) {
      const target = substitute(ref.target)
      const directory = ref.directory === undefined ? undefined : substitute(ref.directory)
      const input = resolveInput({ ...ref, target, directory, start, end }, definitions)
      budget -= input.target.length + (input.directory?.length ?? 0)
      // Exceeding this limit is not consent to translate the entire archive.
      if (budget < 0) throw new Error('论文的文件路径宏展开过大，已停止处理。请使用保留原页模式。')
      yield input
    }
  }
  return text.length
}

export function collectFileInputs(source: string, exists?: FileExists): FileInput[] {
  return [...inputEvents(source, new Map(), exists)].filter(ref => ref.name !== 'includeonly')
}
