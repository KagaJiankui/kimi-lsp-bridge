// Minimal block-YAML parser: indentation maps, `-` sequences, scalars,
// quoted strings, comments, booleans/null/numbers, inline flow []/{}.
// Pure stdlib. Covers the config schema we ship; not full YAML 1.2.
'use strict';

export function parseYaml(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw);
    if (line.trim() === '') continue;
    const indent = line.search(/\S/);
    if (indent < 0) continue;
    lines.push({ indent, text: line.slice(indent) });
  }
  if (lines.length === 0) return {};
  const [value] = parseNode(lines, 0, lines[0].indent);
  return value ?? {};
}

function parseNode(lines, i, indent) {
  if (i >= lines.length) return [null, i];
  const line = lines[i];
  if (line.indent < indent) return [null, i];
  if (line.text === '-' || line.text.startsWith('- ')) {
    return parseSequence(lines, i, indent);
  }
  if (isMapEntry(line.text)) {
    return parseMapping(lines, i, indent);
  }
  return [parseScalar(line.text), i + 1];
}

function parseSequence(lines, i, indent) {
  const arr = [];
  let j = i;
  while (j < lines.length) {
    const line = lines[j];
    if (line.indent < indent) break;
    if (line.indent === indent && (line.text === '-' || line.text.startsWith('- '))) {
      const rest = line.text === '-' ? '' : line.text.slice(2).trim();
      j += 1;
      if (rest === '') {
        if (j < lines.length && lines[j].indent > indent) {
          const [val, nj] = parseNode(lines, j, lines[j].indent);
          arr.push(val);
          j = nj;
        } else {
          arr.push(null);
        }
      } else if (isMapEntry(rest)) {
        const item = {};
        const { key, val } = splitMapEntry(rest);
        if (val === '') {
          if (j < lines.length && lines[j].indent > indent) {
            const [v, nj] = parseNode(lines, j, lines[j].indent);
            item[key] = v;
            j = nj;
          } else item[key] = null;
        } else if (isInlineFlow(val)) item[key] = parseFlow(val);
        else item[key] = parseScalar(val);
        // absorb additional keys of this map item (deeper indent)
        while (j < lines.length && lines[j].indent > indent) {
          if (lines[j].text === '-' || lines[j].text.startsWith('- ')) break;
          const [kv, nj2] = parseMapping(lines, j, lines[j].indent);
          Object.assign(item, kv);
          j = nj2;
        }
        arr.push(item);
      } else if (isInlineFlow(rest)) {
        arr.push(parseFlow(rest));
      } else {
        arr.push(parseScalar(rest));
      }
      continue;
    }
    break;
  }
  return [arr, j];
}

function parseMapping(lines, i, indent) {
  const obj = {};
  let j = i;
  while (j < lines.length) {
    const line = lines[j];
    if (line.indent !== indent) break;
    if (line.text === '-' || line.text.startsWith('- ')) break;
    if (!isMapEntry(line.text)) break;
    const { key, val } = splitMapEntry(line.text);
    j += 1;
    if (val === '') {
      if (j < lines.length && lines[j].indent > indent) {
        const [v, nj] = parseNode(lines, j, lines[j].indent);
        obj[key] = v;
        j = nj;
      } else {
        obj[key] = null;
      }
    } else if (isInlineFlow(val)) {
      obj[key] = parseFlow(val);
    } else {
      obj[key] = parseScalar(val);
    }
  }
  return [obj, j];
}

function isMapEntry(s) {
  return topLevelColon(s) !== -1;
}

function splitMapEntry(s) {
  const i = topLevelColon(s);
  return { key: s.slice(0, i).trim(), val: s.slice(i + 1).trim() };
}

function topLevelColon(s) {
  let inS = false, inD = false, depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (!inS && !inD) {
      if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
      else if (c === ':' && depth === 0) return i;
    }
  }
  return -1;
}

function isInlineFlow(s) {
  const t = s.trim();
  return (t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'));
}

function stripComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD) return line.slice(0, i);
  }
  return line;
}

function parseScalar(v) {
  v = v.trim();
  if (v === '') return null;
  const u = unquote(v);
  if (u !== v) return u;
  if (v === 'null' || v === '~') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return parseFloat(v);
  return u;
}

function unquote(v) {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseFlow(s) {
  s = s.trim();
  if (s.startsWith('[')) return parseFlowList(s);
  if (s.startsWith('{')) return parseFlowMap(s);
  return parseScalar(s);
}

function parseFlowList(s) {
  const body = s.slice(1, -1);
  return splitTopLevel(body, ',').map((p) => p.trim()).filter(Boolean).map(parseFlow);
}

function parseFlowMap(s) {
  const body = s.slice(1, -1);
  const out = {};
  for (const part of splitTopLevel(body, ',')) {
    const i = topLevelColon(part);
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    out[unquote(key)] = parseFlow(val);
  }
  return out;
}

function splitTopLevel(s, sep) {
  const out = [];
  let depth = 0, inS = false, inD = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (!inS && !inD) {
      if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
      else if (c === sep && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
    }
  }
  out.push(s.slice(start));
  return out;
}
