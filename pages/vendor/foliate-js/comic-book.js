export function parseComicInfoMangaDirection(xmlText, Parser = globalThis.DOMParser) {
    if (typeof xmlText !== 'string' || !xmlText.trim() || typeof Parser !== 'function')
        return null
    try {
        const doc = new Parser().parseFromString(xmlText, 'application/xml')
        const parserErrors = doc?.getElementsByTagName?.('parsererror')
        if (parserErrors?.length) return null
        const elements = Array.from(doc?.getElementsByTagName?.('*') ?? [])
        const manga = elements.find(element =>
            String(element.localName || element.nodeName || '')
                .split(':').pop().toLowerCase() === 'manga')
        if (!manga) return null
        const value = String(manga.textContent || '').replace(/\s+/g, '').toLowerCase()
        if (value === 'yesandrighttoleft') return 'rtl'
        if (value === 'no') return 'ltr'
        // "Yes" identifies manga content but does not specify its reading direction.
        return null
    } catch (error) {
        return null
    }
}

const makeDirectoryTOC = files => {
    const roots = []
    const byPath = new Map()
    let rootPages = null
    for (const name of files) {
        const parts = name.split('/').filter(Boolean)
        if (parts.length === 1) {
            if (!rootPages) {
                rootPages = { label: '漫畫頁面', href: name }
                roots.push(rootPages)
            }
            continue
        }
        let parent = null
        let path = ''
        for (let i = 0; i < parts.length - 1; i++) {
            path = path ? path + '/' + parts[i] : parts[i]
            let node = byPath.get(path)
            if (!node) {
                node = { label: parts[i], href: name, subitems: [] }
                byPath.set(path, node)
                if (parent) parent.subitems.push(node)
                else roots.push(node)
            }
            parent = node
        }
    }
    return roots.length ? roots : [{ label: '漫畫', href: files[0] }]
}

export const makeComicBook = async ({ entries, loadText, loadBlob, getSize }, file) => {
    let direction = null
    const comicInfoEntry = entries.find(entry =>
        String(entry.filename || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'comicinfo.xml')
    if (comicInfoEntry && typeof loadText === 'function') {
        try {
            direction = parseComicInfoMangaDirection(await loadText(comicInfoEntry.filename))
        } catch (error) {
            console.warn('[Foliate CBZ] ComicInfo.xml could not be read; using the default page direction.', error)
        }
    }

    const cache = new Map()
    const urls = new Map()
    const load = async name => {
        if (cache.has(name)) return cache.get(name)
        const src = URL.createObjectURL(await loadBlob(name))
        const page = URL.createObjectURL(
            new Blob([`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin: 0"><img src="${src}"></body></html>`], { type: 'text/html' }))
        urls.set(name, [src, page])
        cache.set(name, page)
        return page
    }
    const unload = name => {
        urls.get(name)?.forEach?.(url => URL.revokeObjectURL(url))
        urls.delete(name)
        cache.delete(name)
    }

    const exts = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg', '.jxl', '.avif']
    const files = entries
        .map(entry => entry.filename)
        .filter(name => exts.some(ext => name.toLowerCase().endsWith(ext)))
        .sort(new Intl.Collator([], { numeric: true }).compare)
    if (!files.length) throw new Error('No supported image files in archive')

    const book = {}
    book.getCover = () => loadBlob(files[0])
    book.metadata = { title: file.name }
    if (direction) book.dir = direction
    book.sections = files.map(name => ({
        id: name,
        load: () => load(name),
        unload: () => unload(name),
        size: getSize(name),
    }))
    // CBZ pages are not semantic chapters. Expose folder-level entries; page controls handle individual images.
    book.toc = makeDirectoryTOC(files)
    book.rendition = { layout: 'pre-paginated' }
    book.getLoadedResourceBytes = () => {
        let total = 0
        for (const name of urls.keys()) total += Math.max(0, Number(getSize(name)) || 0)
        return total
    }
    book.resolveHref = href => ({ index: book.sections.findIndex(s => s.id === href) })
    book.splitTOCHref = href => [href, null]
    book.getTOCFragment = doc => doc.documentElement
    book.destroy = () => {
        for (const arr of urls.values())
            for (const url of arr) URL.revokeObjectURL(url)
    }
    return book
}
