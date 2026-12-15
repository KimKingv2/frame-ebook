const parseViewport = str => str
    ?.split(/[,;\s]/) // NOTE: technically, only the comma is valid
    ?.filter(x => x)
    ?.map(x => x.split('=').map(x => x.trim()))

const getViewport = (doc, viewport) => {
    // use `viewBox` for SVG
    if (doc.documentElement.localName === 'svg') {
        const [, , width, height] = doc.documentElement
            .getAttribute('viewBox')?.split(/\s/) ?? []
        return { width, height }
    }

    // get `viewport` `meta` element
    const meta = parseViewport(doc.querySelector('meta[name="viewport"]')
        ?.getAttribute('content'))
    if (meta) return Object.fromEntries(meta)

    // fallback to book's viewport
    if (typeof viewport === 'string') return parseViewport(viewport)
    if (viewport?.width && viewport.height) return viewport

    // if no viewport (possibly with image directly in spine), get image size
    const img = doc.querySelector('img')
    if (img) return { width: img.naturalWidth, height: img.naturalHeight }

    // just show *something*, i guess...
    console.warn(new Error('Missing viewport properties'))
    return { width: 1000, height: 2000 }
}

export class FixedLayout extends HTMLElement {
    static observedAttributes = ['zoom', 'flow']
    #root = this.attachShadow({ mode: 'closed' })
    #observer = new ResizeObserver(() => {
        if (this.#flow === 'scrolled') this.#renderScrollPages()
        else this.#render()
    })
    #spreads
    #sourceDirection = null
    #spreadLocations = new WeakMap()
    #index = -1
    defaultViewport
    spread
    #portrait = false
    #left
    #right
    #center
    #side
    #zoom
    #flow = 'paginated'
    #pageLayout = 'spread'
    #pageContainer
    #scrollContainer
    #scrollPages = []
    #scrollObserver = null
    #scrollIndex = 0
    #scrollFrame = 0
    #loadedSections = new Map()
    #retainedSections = new Set()
    #activeSections = new Set()
    #prefetchGeneration = 0
    #maxCacheBytes = 64 * 1024 * 1024
    #emitReaderStage(stage, index, extra = {}) {
        this.dispatchEvent(new CustomEvent('frame-reader-stage', {
            detail: { stage, index, ...extra },
        }))
    }
    constructor() {
        super()

        const sheet = new CSSStyleSheet()
        this.#root.adoptedStyleSheets = [sheet]
        sheet.replaceSync(`:host {
            width: 100%;
            height: 100%;
            display: block;
            overflow: hidden;
        }
        #page-container {
            width: 100%;
            height: 100%;
            display: flex;
            justify-content: center;
            align-items: center;
            overflow: auto;
        }
        #scroll-container {
            position: relative;
            width: 100%;
            height: 100%;
            display: none;
            overflow: auto;
            overscroll-behavior: contain;
            scroll-behavior: smooth;
        }
        .scroll-slot {
            position: relative;
            width: min(100%, 1080px);
            margin: 0 auto;
            overflow: hidden;
            background: rgba(0, 0, 0, .035);
        }`)

        this.#pageContainer = document.createElement('div')
        this.#pageContainer.id = 'page-container'
        this.#scrollContainer = document.createElement('div')
        this.#scrollContainer.id = 'scroll-container'
        this.#root.append(this.#pageContainer, this.#scrollContainer)
        this.#scrollContainer.addEventListener('scroll', () => this.#onScroll(), { passive: true })
        this.#observer.observe(this)
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'zoom':
                this.#zoom = value !== 'fit-width' && value !== 'fit-page'
                    ? parseFloat(value) : value
                if (this.#flow === 'scrolled') this.#renderScrollPages()
                else this.#render()
                break
            case 'flow': {
                const currentIndex = this.book ? Math.max(0, this.index) : 0
                this.#flow = value === 'scrolled' ? 'scrolled' : 'paginated'
                if (this.book) {
                    if (this.#flow === 'scrolled') this.#showScrollView(currentIndex)
                    else this.#showPageView(currentIndex)
                }
                break
            }
        }
    }
    async #createFrame({ index, src: srcOption }, parent = this.#pageContainer) {
        const srcOptionIsString = typeof srcOption === 'string'
        const src = srcOptionIsString ? srcOption : srcOption?.src
        const onZoom = srcOptionIsString ? null : srcOption?.onZoom
        const element = document.createElement('div')
        element.setAttribute('dir', 'ltr')
        const iframe = document.createElement('iframe')
        element.append(iframe)
        Object.assign(iframe.style, {
            border: '0',
            display: 'none',
            overflow: 'hidden',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        iframe.setAttribute('scrolling', 'no')
        iframe.setAttribute('part', 'filter')
        parent.append(element)
        if (!src) return { blank: true, element, iframe }
        return new Promise((resolve, reject) => {
            let settled = false
            let timer = 0
            const cleanup = () => {
                if (timer) window.clearTimeout(timer)
                iframe.removeEventListener('load', onLoad)
                iframe.removeEventListener('error', onError)
            }
            const fail = error => {
                if (settled) return
                settled = true
                cleanup()
                reject(error)
            }
            const onLoad = () => {
                if (settled) return
                try {
                    const doc = iframe.contentDocument
                    if (!doc) throw new Error('漫畫閱讀頁面沒有建立 document')
                    this.dispatchEvent(new CustomEvent('load', { detail: { doc, index } }))
                    const { width, height } = getViewport(doc, this.defaultViewport)
                    settled = true
                    cleanup()
                    resolve({
                        element, iframe,
                        width: parseFloat(width),
                        height: parseFloat(height),
                        onZoom,
                    })
                } catch (error) {
                    fail(error)
                }
            }
            const onError = () => fail(new Error('漫畫第 ' + (index + 1) + ' 頁 iframe 載入失敗'))
            timer = window.setTimeout(() => {
                fail(new Error('漫畫第 ' + (index + 1) + ' 頁載入逾時（45 秒）'))
            }, 45000)
            iframe.addEventListener('load', onLoad, { once: true })
            iframe.addEventListener('error', onError, { once: true })
            iframe.src = src
        })
    }
    #render(side = this.#side) {
        if (this.#flow === 'scrolled') {
            this.#renderScrollPages()
            return
        }
        if (!side) return
        const left = this.#left ?? {}
        const right = this.#center ?? this.#right ?? {}
        const target = side === 'left' ? left : right
        const { width, height } = this.getBoundingClientRect()
        const portrait = this.spread !== 'both' && this.spread !== 'portrait'
            && height > width
        this.#portrait = portrait
        const blankWidth = left.width ?? right.width ?? 0
        const blankHeight = left.height ?? right.height ?? 0

        const scale = typeof this.#zoom === 'number' && !isNaN(this.#zoom)
            ? this.#zoom
            : (this.#zoom === 'fit-width'
                ? (portrait || this.#center
                    ? width / (target.width ?? blankWidth)
                    : width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)))
                : (portrait || this.#center
                    ? Math.min(
                        width / (target.width ?? blankWidth),
                        height / (target.height ?? blankHeight))
                    : Math.min(
                        width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)),
                        height / Math.max(
                            left.height ?? blankHeight,
                            right.height ?? blankHeight)))
            ) || 1

        const transform = frame => {
            let { element, iframe, width, height, blank, onZoom } = frame
            if (!iframe) return
            if (onZoom) onZoom({ doc: frame.iframe.contentDocument, scale })
            const iframeScale = onZoom ? scale : 1
            Object.assign(iframe.style, {
                width: `${width * iframeScale}px`,
                height: `${height * iframeScale}px`,
                transform: onZoom ? 'none' : `scale(${scale})`,
                transformOrigin: 'top left',
                display: blank ? 'none' : 'block',
            })
            Object.assign(element.style, {
                width: `${(width ?? blankWidth) * scale}px`,
                height: `${(height ?? blankHeight) * scale}px`,
                overflow: 'hidden',
                display: 'block',
                flexShrink: '0',
                marginBlock: 'auto',
                boxShadow: '0 14px 34px rgba(0, 0, 0, .28)',
            })
            if (portrait && frame !== target) {
                element.style.display = 'none'
            }
        }
        if (this.#center) {
            transform(this.#center)
        } else {
            transform(left)
            transform(right)
        }
    }
    async #showSpread({ left, right, center, side }) {
        this.#pageContainer.replaceChildren()
        this.#left = null
        this.#right = null
        this.#center = null
        if (center) {
            this.#center = await this.#createFrame(center)
            this.#side = 'center'
            this.#render()
        } else {
            const [leftFrame, rightFrame] = await Promise.all([
                this.#createFrame(left),
                this.#createFrame(right),
            ])
            this.#left = leftFrame
            this.#right = rightFrame
            this.#side = this.#left.blank ? 'right'
                : this.#right.blank ? 'left' : side
            this.#render()
        }
    }
    #goLeft() {
        if (this.#center || this.#left?.blank) return
        if (this.#portrait && this.#left?.element?.style?.display === 'none') {
            this.#side = 'left'
            this.#render()
            this.#reportLocation('page')
            return true
        }
    }
    #goRight() {
        if (this.#center || this.#right?.blank) return
        if (this.#portrait && this.#right?.element?.style?.display === 'none') {
            this.#side = 'right'
            this.#render()
            this.#reportLocation('page')
            return true
        }
    }
    open(book) {
        this.book = book
        this.#sourceDirection = book.dir === 'rtl' || book.dir === 'ltr' ? book.dir : null
        this.#buildSpreads()
        this.#pageContainer.style.display = 'flex'
        this.#scrollContainer.style.display = 'none'
    }
    #buildSpreads() {
        const { rendition } = this.book
        this.spread = rendition?.spread
        this.defaultViewport = rendition?.viewport

        // Some page-per-spine comic EPUBs mark every image as page-spread-center.
        // In two-page mode that metadata otherwise forces every page into its
        // own spread. Keep the opening cover centered, then pair the remaining
        // center-marked pages when the marker clearly applies to the whole book.
        const centeredSections = this.book.sections.filter(section =>
            section.pageSpread === 'center').length
        const pairCenterMarkedPages = rendition?.spread !== 'none'
            && this.book.sections.length >= 4
            && centeredSections >= Math.max(4, Math.ceil(this.book.sections.length * 0.8))

        const rtl = this.book.dir === 'rtl'
        const ltr = !rtl
        this.rtl = rtl

        if (rendition?.spread === 'none')
            this.#spreads = this.book.sections.map(section => ({ center: section }))
        else this.#spreads = this.book.sections.reduce((arr, section, i) => {
            const last = arr[arr.length - 1]
            const declaredPageSpread = section.pageSpread
            const pageSpread = pairCenterMarkedPages && i > 0
                && declaredPageSpread === 'center'
                ? undefined : declaredPageSpread
            const newSpread = () => {
                const spread = {}
                arr.push(spread)
                return spread
            }
            if (pageSpread === 'center') {
                const spread = last.left || last.right ? newSpread() : last
                spread.center = section
            }
            else if (pageSpread === 'left') {
                const spread = last.center || last.left || ltr && i ? newSpread() : last
                spread.left = section
            }
            else if (pageSpread === 'right') {
                const spread = last.center || last.right || rtl && i ? newSpread() : last
                spread.right = section
            }
            else if (ltr) {
                if (last.center || last.right) newSpread().left = section
                else if (last.left || !i) last.right = section
                else last.left = section
            }
            else {
                if (last.center || last.left) newSpread().right = section
                else if (last.right || !i) last.left = section
                else last.right = section
            }
            return arr
        }, [{}])
        this.#spreadLocations = new WeakMap()
        for (let index = 0; index < this.#spreads.length; index++) {
            const spread = this.#spreads[index]
            if (spread.left) this.#spreadLocations.set(spread.left, { index, side: 'left' })
            if (spread.right) this.#spreadLocations.set(spread.right, { index, side: 'right' })
            if (spread.center) this.#spreadLocations.set(spread.center, { index, side: 'center' })
        }
    }
    #spreadSections(index) {
        const spread = this.#spreads?.[index]
        if (!spread) return []
        return [...new Set([spread.center, spread.left, spread.right].filter(Boolean))]
    }
    #windowSections(index) {
        return [...new Set([
            ...this.#spreadSections(index - 1),
            ...this.#spreadSections(index),
            ...this.#spreadSections(index + 1),
        ])]
    }
    #cacheBytes() {
        const bytes = Number(this.book?.getLoadedResourceBytes?.())
        return Number.isFinite(bytes) && bytes > 0 ? bytes : 0
    }
    #releaseSection(section, entry = this.#loadedSections.get(section)) {
        if (!entry || this.#loadedSections.get(section) !== entry) return
        if (!entry.loaded) {
            entry.retain = false
            return
        }
        this.#loadedSections.delete(section)
        try {
            section.unload?.()
        } catch (error) {
            console.warn('[Foliate] Could not release cached comic page resource:', error)
        }
    }
    #loadSection(section) {
        if (!section) return Promise.resolve(null)
        let entry = this.#loadedSections.get(section)
        if (entry) {
            entry.retain = this.#retainedSections.has(section)
            this.#loadedSections.delete(section)
            this.#loadedSections.set(section, entry)
            return entry.promise
        }
        entry = {
            loaded: false,
            retain: this.#retainedSections.has(section),
            src: null,
            promise: null,
        }
        entry.promise = Promise.resolve().then(() => section.load?.()).then(src => {
            entry.loaded = true
            entry.src = src
            if (!entry.retain) this.#releaseSection(section, entry)
            return src
        }).catch(error => {
            if (this.#loadedSections.get(section) === entry)
                this.#loadedSections.delete(section)
            throw error
        })
        this.#loadedSections.set(section, entry)
        return entry.promise
    }
    #setRetainedSections(sections) {
        this.#retainedSections = new Set(sections.filter(Boolean))
        for (const [section, entry] of [...this.#loadedSections]) {
            entry.retain = this.#retainedSections.has(section)
            if (!entry.retain && entry.loaded) this.#releaseSection(section, entry)
        }
    }
    #trimCacheBudget() {
        let bytes = this.#cacheBytes()
        if (bytes <= this.#maxCacheBytes) return
        const candidates = [...this.#loadedSections.entries()]
            .filter(([section, entry]) => entry.loaded && !this.#activeSections.has(section))
            .sort(([a], [b]) => {
                const aIndex = this.book.sections.indexOf(a)
                const bIndex = this.book.sections.indexOf(b)
                const aPrevious = aIndex >= 0 && aIndex < this.index
                const bPrevious = bIndex >= 0 && bIndex < this.index
                if (aPrevious !== bPrevious) return aPrevious ? -1 : 1
                return Math.abs(bIndex - this.index) - Math.abs(aIndex - this.index)
            })
        for (const [section, entry] of candidates) {
            this.#releaseSection(section, entry)
            bytes = this.#cacheBytes()
            if (bytes <= this.#maxCacheBytes) break
        }
    }
    #prefetchAdjacentSpreads(index) {
        const generation = ++this.#prefetchGeneration
        void (async () => {
            // The next spread is most likely to be needed, so it gets first
            // claim on the cache budget. The previous spread is secondary.
            for (const spreadIndex of [index + 1, index - 1]) {
                if (generation !== this.#prefetchGeneration) return
                for (const section of this.#spreadSections(spreadIndex)) {
                    if (generation !== this.#prefetchGeneration) return
                    if (!this.#retainedSections.has(section)) continue
                    if (this.#loadedSections.get(section)?.loaded) continue
                    const bytes = this.#cacheBytes()
                    const estimate = Math.max(0, Number(section.size) || 0)
                    if (bytes >= this.#maxCacheBytes ||
                        (bytes > 0 && estimate > this.#maxCacheBytes - bytes)) break
                    try {
                        await this.#loadSection(section)
                    } catch (error) {
                        console.warn('[Foliate] Adjacent comic spread prefetch failed:', error)
                        continue
                    }
                    this.#trimCacheBudget()
                    if (this.#cacheBytes() >= this.#maxCacheBytes) break
                }
            }
        })()
    }
    get index() {
        if (this.#flow === 'scrolled') return this.#scrollIndex
        const spread = this.#spreads[this.#index]
        if (!spread) return -1
        const section = spread.center ?? (this.#side === 'left'
            ? spread.left ?? spread.right : spread.right ?? spread.left)
        return section ? this.book.sections.indexOf(section) : -1
    }
    #reportLocation(reason, index = this.index, fraction = 0) {
        // SectionProgress treats size as the fraction of a page covered by this
        // location update, not as the image's byte size. A page turn advances
        // by one full image; continuous scrolling reports only its in-page
        // fraction.
        const size = reason === 'page' ? 1 : 0
        this.dispatchEvent(new CustomEvent('relocate', { detail:
            { reason, range: null, index, fraction, size } }))
    }
    getSpreadOf(section) {
        return section ? this.#spreadLocations.get(section) : undefined
    }
    async goToSpread(index, side, reason) {
        if (index < 0 || index > this.#spreads.length - 1) return
        if (index === this.#index) {
            this.#side = side ?? this.#side
            this.#render(this.#side)
            // Even without changing the spread, the requested page can be the
            // opposite half of this spread. Publish that exact section so the
            // persisted index/side does not fall back to the opening page.
            this.#reportLocation(reason)
            return
        }
        // Treat a spread change as a transaction. A failed Range read must not
        // leave the logical page index ahead of the still-visible old spread.
        const previousIndex = this.#index
        const previousSide = this.#side
        this.#index = index
        const spread = this.#spreads[index]
        const targetSections = this.#spreadSections(index)
        this.#prefetchGeneration++
        this.#setRetainedSections([...this.#activeSections, ...targetSections])
        this.#emitReaderStage('section-loading', index)
        try {
            if (spread.center) {
                const sectionIndex = this.book.sections.indexOf(spread.center)
                const src = await this.#loadSection(spread.center)
                this.#emitReaderStage('section-ready', index)
                this.#emitReaderStage('iframe-loading', index)
                await this.#showSpread({ center: { index: sectionIndex, src } })
            } else {
                const indexL = this.book.sections.indexOf(spread.left)
                const indexR = this.book.sections.indexOf(spread.right)
                // Fetch the two pages together. A spread should not wait for
                // the left image before even requesting the right image.
                const [srcL, srcR] = await Promise.all([
                    this.#loadSection(spread.left),
                    this.#loadSection(spread.right),
                ])
                const left = { index: indexL, src: srcL }
                const right = { index: indexR, src: srcR }
                this.#emitReaderStage('section-ready', index)
                this.#emitReaderStage('iframe-loading', index)
                await this.#showSpread({ left, right, side })
            }
            this.#activeSections = new Set(targetSections)
            this.#setRetainedSections(this.#windowSections(index))
            this.#trimCacheBudget()
            if (this.#flow !== 'scrolled') this.#prefetchAdjacentSpreads(index)
            this.#emitReaderStage('iframe-ready', index)
            this.#emitReaderStage('layout-ready', index)
            this.#reportLocation(reason)
        } catch (error) {
            this.#index = previousIndex
            this.#side = previousSide
            this.#prefetchGeneration++
            this.#setRetainedSections(
                previousIndex >= 0 ? this.#windowSections(previousIndex) : []
            )
            this.#trimCacheBudget()
            if (previousIndex >= 0 && this.#flow !== 'scrolled') {
                this.#prefetchAdjacentSpreads(previousIndex)
            }
            this.#emitReaderStage('failed', index, {
                message: error?.message || String(error),
            })
            throw error
        }
    }
    async select(target) {
        await this.goTo(target)
        // TODO
    }
    async goTo(target) {
        const { book } = this
        const resolved = await target
        const section = book.sections[resolved?.index]
        if (!section) return
        if (this.#flow === 'scrolled') return this.#scrollToIndex(resolved.index)
        const { index, side } = this.getSpreadOf(section)
        await this.goToSpread(index, side)
    }
    async next() {
        if (this.#flow === 'scrolled') return this.#scrollToIndex(this.#scrollIndex + 1)
        const s = this.rtl ? this.#goLeft() : this.#goRight()
        if (!s) return this.goToSpread(this.#index + 1, this.rtl ? 'right' : 'left', 'page')
    }
    async prev() {
        if (this.#flow === 'scrolled') return this.#scrollToIndex(this.#scrollIndex - 1)
        const s = this.rtl ? this.#goRight() : this.#goLeft()
        if (!s) return this.goToSpread(this.#index - 1, this.rtl ? 'left' : 'right', 'page')
    }
    setReadingDirection(direction, { deferNavigation = false } = {}) {
        if (!this.book) return
        const next = direction === 'rtl' || direction === 'ltr'
            ? direction : this.#sourceDirection
        if (this.book.dir === next) return

        const currentIndex = this.index
        const currentSection = this.book.sections[
            Number.isInteger(currentIndex) && currentIndex >= 0 ? currentIndex : 0
        ]
        this.book.dir = next
        this.#buildSpreads()
        if (deferNavigation) {
            this.#index = -1
            return
        }
        // Continuous scrolling keeps the same linear page sequence. The new
        // direction is already stored for the next switch to spread layout.
        if (this.#flow === 'scrolled') return
        this.#index = -1
        const target = currentSection ? this.getSpreadOf(currentSection) : null
        if (target) return this.goToSpread(target.index, target.side, 'page')
    }
    setFlow(mode) {
        if (mode === 'scrolled') this.setAttribute('flow', 'scrolled')
        else this.removeAttribute('flow')
    }
    setPageLayout(layout, { deferNavigation = false } = {}) {
        const next = layout === '1' || layout === 'single' ? 'single' : 'spread'
        const currentIndex = this.book ? Math.max(0, this.index) : 0
        const desiredSpread = next === 'single' ? 'none' : 'auto'
        if (!this.book) {
            this.#pageLayout = next
            return
        }
        if (next === this.#pageLayout && this.book.rendition?.spread === desiredSpread) return
        this.#pageLayout = next
        this.book.rendition = { ...(this.book.rendition || {}), spread: desiredSpread }
        this.#buildSpreads()
        if (deferNavigation) {
            this.#index = -1
            return
        }
        if (this.#flow === 'scrolled') {
            this.#scrollIndex = currentIndex
            return this.#scrollToIndex(currentIndex, false)
        }
        this.#index = -1
        const section = this.book.sections[currentIndex]
        const target = this.getSpreadOf(section)
        if (target) return this.goToSpread(target.index, target.side, 'page')
    }
    #showScrollView(currentIndex) {
        this.#disposeScrollView()
        this.#pageContainer.style.display = 'none'
        this.#scrollContainer.style.display = 'block'
        this.#scrollPages = (this.book.sections || []).map((section, index) => {
            const slot = document.createElement('div')
            slot.className = 'scroll-slot'
            slot.dataset.index = String(index)
            slot.style.aspectRatio = '0.72'
            slot.style.width = 'min(100%, 1080px)'
            this.#scrollContainer.append(slot)
            return { index, section, slot, frame: null, loading: false }
        })
        this.#scrollIndex = Math.max(0, Math.min(currentIndex, this.#scrollPages.length - 1))
        if ('IntersectionObserver' in window) {
            this.#scrollObserver = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue
                    const index = Number(entry.target.dataset.index)
                    const page = this.#scrollPages[index]
                    if (page) this.#loadScrollPage(page)
                }
            }, { root: this.#scrollContainer, rootMargin: '150% 0px' })
            for (const page of this.#scrollPages) this.#scrollObserver.observe(page.slot)
        } else {
            for (const page of this.#scrollPages) this.#loadScrollPage(page)
        }
        requestAnimationFrame(() => this.#scrollToIndex(this.#scrollIndex, false))
    }
    #disposeScrollView() {
        this.#scrollObserver?.disconnect()
        this.#scrollObserver = null
        for (const page of this.#scrollPages) {
            if (page.frame) page.section.unload?.()
        }
        this.#scrollPages = []
        this.#scrollContainer.replaceChildren()
    }
    async #loadScrollPage(page) {
        if (page.loading || page.frame) return
        page.loading = true
        try {
            const src = await page.section.load?.()
            const frame = await this.#createFrame({ index: page.index, src }, page.slot)
            page.frame = frame
            this.#renderScrollPage(page)
        } catch (error) {
            page.slot.style.background = 'rgba(170, 70, 70, .16)'
            console.error('Could not load comic page', page.index, error)
        } finally {
            page.loading = false
        }
    }
    #renderScrollPage(page) {
        if (!page?.frame || !this.#scrollContainer.clientWidth) return
        const { frame } = page
        const maxWidth = Math.min(this.#scrollContainer.clientWidth, 1080)
        const scale = maxWidth / (frame.width || maxWidth)
        const width = (frame.width || maxWidth) * scale
        const height = (frame.height || maxWidth * 1.4) * scale
        page.slot.style.width = width + 'px'
        page.slot.style.height = height + 'px'
        page.slot.style.aspectRatio = 'auto'
        Object.assign(frame.element.style, {
            position: 'absolute',
            inset: '0',
            width: width + 'px',
            height: height + 'px',
            display: 'block',
            overflow: 'hidden',
            margin: '0 auto',
            flexShrink: '0',
            boxShadow: '0 9px 26px rgba(0, 0, 0, .24)',
        })
        Object.assign(frame.iframe.style, {
            width: (frame.width || maxWidth) + 'px',
            height: (frame.height || height) + 'px',
            transform: 'scale(' + scale + ')',
            transformOrigin: 'top left',
            display: frame.blank ? 'none' : 'block',
        })
    }
    #renderScrollPages() {
        if (this.#flow !== 'scrolled') return
        for (const page of this.#scrollPages) this.#renderScrollPage(page)
    }
    #scrollToIndex(index, smooth = true) {
        const targetIndex = Math.max(0, Math.min(index, this.#scrollPages.length - 1))
        const page = this.#scrollPages[targetIndex]
        if (!page) return
        this.#scrollIndex = targetIndex
        this.#loadScrollPage(page)
        this.#scrollContainer.scrollTo({
            top: page.slot.offsetTop,
            behavior: smooth ? 'smooth' : 'auto',
        })
        this.#reportLocation('page', targetIndex, 0)
    }
    #onScroll() {
        if (this.#flow !== 'scrolled' || this.#scrollFrame) return
        this.#scrollFrame = requestAnimationFrame(() => {
            this.#scrollFrame = 0
            const pages = this.#scrollPages
            if (!pages.length) return
            const marker = this.#scrollContainer.scrollTop + this.#scrollContainer.clientHeight * .45
            let current = pages[0]
            let distance = Infinity
            for (const page of pages) {
                const middle = page.slot.offsetTop + page.slot.offsetHeight / 2
                const nextDistance = Math.abs(middle - marker)
                if (nextDistance < distance) {
                    current = page
                    distance = nextDistance
                }
            }
            const maxScroll = Math.max(0, current.slot.offsetHeight - this.#scrollContainer.clientHeight)
            const fraction = maxScroll
                ? Math.max(0, Math.min(1, (this.#scrollContainer.scrollTop - current.slot.offsetTop) / maxScroll))
                : 0
            if (current.index !== this.#scrollIndex) {
                this.#scrollIndex = current.index
                this.#reportLocation('scroll', current.index, fraction)
            } else {
                this.#reportLocation('scroll', current.index, fraction)
            }
        })
    }
    #showPageView(currentIndex) {
        this.#disposeScrollView()
        this.#scrollContainer.style.display = 'none'
        this.#pageContainer.style.display = 'flex'
        this.#index = -1
        const section = this.book.sections[currentIndex]
        const target = this.getSpreadOf(section)
        if (target) this.goToSpread(target.index, target.side, 'page')
    }
    getContents() {
        if (this.#flow === 'scrolled') {
            return this.#scrollPages.filter(page => page.frame).map(page => ({
                doc: page.frame.iframe.contentDocument,
                index: page.index,
            }))
        }
        return Array.from(this.#pageContainer.querySelectorAll('iframe'), (frame, index) => ({
            doc: frame.contentDocument,
            index,
        }))
    }
    destroy() {
        this.#prefetchGeneration++
        this.#observer.unobserve(this)
        this.#disposeScrollView()
        for (const [section, entry] of [...this.#loadedSections])
            this.#releaseSection(section, entry)
        this.#setRetainedSections([])
        this.book?.destroy?.()
        if (this.#scrollFrame) cancelAnimationFrame(this.#scrollFrame)
    }
}

customElements.define('foliate-fxl', FixedLayout)
