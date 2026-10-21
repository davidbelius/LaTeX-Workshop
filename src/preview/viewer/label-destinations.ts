import * as fs from 'fs'

export type LabelDestination = { label: string, destination: string, number: string }

function groupAt(text: string, start: number): { content: string, end: number } | undefined {
    if (text[start] !== '{') {
        return
    }
    let depth = 0
    for (let index = start; index < text.length; index++) {
        if (text[index] === '{' && text[index - 1] !== '\\') {
            depth++
        } else if (text[index] === '}' && text[index - 1] !== '\\' && --depth === 0) {
            return { content: text.slice(start + 1, index), end: index + 1 }
        }
    }
    return
}

export function parseLabelDestinations(content: string): LabelDestination[] {
    const labels: LabelDestination[] = []
    for (const line of content.split(/\r?\n/)) {
        if (!line.startsWith('\\newlabel')) {
            continue
        }
        const label = groupAt(line, '\\newlabel'.length)
        const record = label && groupAt(line, label.end)
        if (!label || !record || label.content.endsWith('@cref')) {
            continue
        }
        const fields: string[] = []
        for (let offset = 0; offset < record.content.length && fields.length < 4;) {
            const field = groupAt(record.content, offset)
            if (!field) {
                break
            }
            fields.push(field.content)
            offset = field.end
        }
        const destination = fields[3]
        if (destination) {
            labels.push({
                label: label.content,
                destination,
                number: fields[0].replace(/\\(?:protect|relax)\b/g, '').replace(/[{}]/g, '').trim()
            })
        }
    }
    return labels
}

export function readLabelDestinations(auxFile: string): LabelDestination[] {
    try {
        return parseLabelDestinations(fs.readFileSync(auxFile, 'utf8'))
    } catch {
        return []
    }
}
