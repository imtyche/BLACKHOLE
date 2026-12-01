const ES_BASE = 'http://192.168.31.111:9200';

// ---- Elasticsearch 认证（Basic Auth）----
const ES_USER = 'elastic';
const ES_PASSWORD = 'shujuku129!';
const ES_AUTH = 'Basic ' + btoa(`${ES_USER}:${ES_PASSWORD}`);

function esHeaders(extra = {}) {
    return { 'Content-Type': 'application/json', 'Authorization': ES_AUTH, ...extra };
}

let currentDoc = null;
let isEditMode = false;

// ---- 瀑布流分页状态 ----
const PAGE_SIZE = 10;
let searchState = {
    query: '',
    from: 0,
    total: 0,
    loading: false,
    exhausted: false,
    sort: 'score',           // 'score' | 'time_desc' | 'time_asc'
    filters: {
        timeRange: 'all',    // 'all' | 'today' | '7d' | '30d'
        username: '',
        hasImage: false
    },
    availableUsers: []       // 从聚合结果填充
};

function getIndex() {
    return document.getElementById('indexName').value.trim();
}

function setStatus(msg, type = '') {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.className = 'mb-5 text-sm text-center min-h-[20px] ' +
        (type === 'error' ? 'text-red-400' : type === 'loading' ? 'text-purple-400' : type === 'success' ? 'text-cyan-400' : 'text-slate-500');
}

function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** 将 Markdown 渲染为 HTML（详情 / 全屏 / 可视化编辑用） */
function renderMarkdown(md) {
    if (!md) return '';
    if (typeof marked === 'undefined') {
        return escapeHtml(md).replace(/\n/g, '<br>');
    }
    try {
        // 统一配置，兼容 marked v4 / v5+ / v9+
        const options = {
            breaks: true,      // 支持换行
            gfm: true,         // GitHub Flavored Markdown
            headerIds: false,
            mangle: false
        };
        if (typeof marked.setOptions === 'function') {
            marked.setOptions(options);
        }
        if (typeof marked.parse === 'function') {
            return marked.parse(md, options);
        }
        return marked(md, options);
    } catch (e) {
        console.warn('MD render failed', e);
        return escapeHtml(md).replace(/\n/g, '<br>');
    }
}

// ==========================================================================
// 搜索查询解析（语法增强）
// 支持：空格=AND · "精确短语" · OR / | · -排除 · user:xx · id:xx
// ==========================================================================

function parseSearchQuery(raw) {
    const q = (raw || '').trim();
    if (!q) return { match_all: {} };

    const must = [];
    const mustNot = [];
    const should = [];
    let fieldFilters = [];

    // 提取字段限定 user: / username: / id:
    let working = q.replace(/\b(user|username|id)\s*:\s*([^\s"]+)/gi, (_, field, val) => {
        const f = field.toLowerCase() === 'user' ? 'username' : field.toLowerCase();
        if (f === 'id') {
            fieldFilters.push({ term: { id: val } });
        } else {
            fieldFilters.push({ match: { [f]: val } });
        }
        return ' ';
    });

    // 提取 "精确短语"
    const phrases = [];
    working = working.replace(/"([^"]+)"/g, (_, phrase) => {
        phrases.push(phrase.trim());
        return ' ';
    });
    phrases.forEach(p => {
        if (p) must.push({ match_phrase: { fragments: p } });
    });

    // 按 OR / | 分割成子句，再处理每个子句内的 AND 与排除
    const orParts = working.split(/\s+(?:OR|\|)\s+/i).map(s => s.trim()).filter(Boolean);

    orParts.forEach(part => {
        const tokens = part.split(/\s+/).filter(Boolean);
        const andTerms = [];
        const notTerms = [];
        tokens.forEach(t => {
            if (t.startsWith('-') && t.length > 1) {
                notTerms.push(t.slice(1));
            } else if (t) {
                andTerms.push(t);
            }
        });
        notTerms.forEach(t => mustNot.push({ match: { fragments: t } }));
        if (andTerms.length === 1) {
            should.push({ match: { fragments: { query: andTerms[0], operator: 'and' } } });
        } else if (andTerms.length > 1) {
            should.push({
                match: { fragments: { query: andTerms.join(' '), operator: 'and' } }
            });
        }
    });

    // 组装 bool
    const bool = {};
    if (must.length) bool.must = must;
    if (mustNot.length) bool.must_not = mustNot;
    if (fieldFilters.length) {
        bool.filter = (bool.filter || []).concat(fieldFilters);
    }

    if (should.length === 1 && !must.length && !mustNot.length && !fieldFilters.length) {
        // 简单单条件，直接返回
        return should[0];
    }
    if (should.length) {
        bool.should = should;
        bool.minimum_should_match = 1;
    }

    if (!Object.keys(bool).length) {
        return { match: { fragments: { query: q, operator: 'and' } } };
    }
    return { bool };
}

/** 根据当前 filters 生成 filter 子句 */
function buildFilterClauses() {
    const filters = [];
    const f = searchState.filters;

    if (f.username) {
        filters.push({ match: { username: f.username } });
    }

    if (f.hasImage) {
        // 含 base64 图片或 markdown 图片语法（尽量兼容 text 字段）
        filters.push({
            bool: {
                should: [
                    { match_phrase: { fragments: 'data:image' } },
                    { match_phrase: { fragments: '![' } }
                ],
                minimum_should_match: 1
            }
        });
    }

    if (f.timeRange && f.timeRange !== 'all') {
        const now = new Date();
        let gte;
        if (f.timeRange === 'today') {
            gte = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} 00:00:00`;
        } else if (f.timeRange === '7d') {
            const d = new Date(now.getTime() - 7 * 86400000);
            gte = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} 00:00:00`;
        } else if (f.timeRange === '30d') {
            const d = new Date(now.getTime() - 30 * 86400000);
            gte = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} 00:00:00`;
        }
        if (gte) {
            filters.push({
                range: { time: { gte, format: 'yyyy-MM-dd HH:mm:ss||yyyy-MM-dd||epoch_millis' } }
            });
        }
    }

    return filters;
}

function buildSortClause() {
    if (searchState.sort === 'time_desc') {
        return [{ time: { order: 'desc', unmapped_type: 'date' } }, { _score: 'desc' }];
    }
    if (searchState.sort === 'time_asc') {
        return [{ time: { order: 'asc', unmapped_type: 'date' } }, { _score: 'desc' }];
    }
    // 默认相关度
    return [{ _score: 'desc' }, { time: { order: 'desc', unmapped_type: 'date' } }];
}

// ==========================================================================
// 搜索 + 瀑布流
// ==========================================================================

function buildHitCard(hit) {
    const src = hit._source || {};
    const hl = hit.highlight?.fragments;
    let preview = hl && hl.length ? hl.join(' … ') : (src.fragments || '');
    // 列表预览去掉 data:image base64，避免刷屏（含 markdown 图片语法与裸 base64）
    preview = preview.replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/gi, '[图片]');
    preview = preview.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/gi, '[图片]');
    preview = preview.slice(0, 200);
    const hitStr = encodeURIComponent(JSON.stringify(hit));
    const score = hit._score != null ? Number(hit._score).toFixed(3) : '-';

    return `
    <div data-hit="${hitStr}" onclick="openDetailFromEl(this)"
         class="cosmic-card border border-purple-900/40 rounded-xl p-4 cursor-pointer group">
      <div class="flex items-start justify-between gap-3 mb-2.5">
        <span class="font-mono text-[11px] bg-void-950 text-cyan-400/80 border border-cyan-900/40 px-2 py-0.5 rounded" title="相关度得分">得分 ${escapeHtml(score)}</span>
        <span class="text-[11px] text-slate-500">${escapeHtml(src.time || '-')}</span>
      </div>
      <div class="text-sm text-slate-300 leading-relaxed highlight line-clamp-3 group-hover:text-slate-200 transition-colors">${preview}</div>
      <div class="mt-3 flex items-center gap-1.5 text-[11px] text-slate-500">
        <svg class="w-3.5 h-3.5 text-purple-500/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/>
        </svg>
        ${escapeHtml(src.username || 'unknown')}
      </div>
    </div>`;
}

function updateLoadMoreUI() {
    let el = document.getElementById('loadMoreSentinel');
    const resultsEl = document.getElementById('results');
    if (!resultsEl) return;

    if (!el) {
        el = document.createElement('div');
        el.id = 'loadMoreSentinel';
        el.className = 'py-6 text-center text-sm';
        resultsEl.after(el);
    }

    if (searchState.exhausted) {
        el.innerHTML = searchState.total > 0
            ? `<span class="text-slate-500">已加载全部 ${searchState.total} 条信号</span>`
            : '';
    } else if (searchState.loading) {
        el.innerHTML = `<span class="text-purple-400">正在探测更多…</span>`;
    } else {
        el.innerHTML = `<span class="text-slate-500 opacity-60">向下滚动加载更多</span>`;
    }
}

async function fetchSearchPage(reset) {
    const index = getIndex();
    const q = searchState.query;
    if (!index || !q) return;

    if (searchState.loading) return;
    if (!reset && searchState.exhausted) return;

    searchState.loading = true;
    updateLoadMoreUI();

    const btn = document.getElementById('searchBtn');
    if (reset && btn) btn.disabled = true;

    const queryDsl = parseSearchQuery(q);
    const filterClauses = buildFilterClauses();

    // 把 filter 合并进 query
    let finalQuery = queryDsl;
    if (filterClauses.length) {
        finalQuery = {
            bool: {
                must: [queryDsl],
                filter: filterClauses
            }
        };
    }

    const body = {
        query: finalQuery,
        highlight: {
            fields: {
                fragments: {
                    pre_tags: ['<em>'],
                    post_tags: ['</em>'],
                    fragment_size: 180,
                    number_of_fragments: 2
                }
            }
        },
        from: searchState.from,
        size: PAGE_SIZE,
        sort: buildSortClause(),
        track_scores: true
    };

    // 首次请求时尝试聚合操作员（优先 keyword 子字段）
    if (reset) {
        body.aggs = {
            users: {
                terms: { field: 'username.keyword', size: 30, missing: 'unknown' }
            }
        };
    }

    async function doFetch(reqBody) {
        const res = await fetch(`${ES_BASE}/${encodeURIComponent(index)}/_search`, {
            method: 'POST',
            headers: esHeaders(),
            body: JSON.stringify(reqBody)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
        return res.json();
    }

    try {
        let data;
        try {
            data = await doFetch(body);
        } catch (aggErr) {
            // username.keyword 可能不存在，去掉 aggs 重试
            if (reset && body.aggs) {
                delete body.aggs;
                // 尝试用 username 字段聚合
                body.aggs = {
                    users: { terms: { field: 'username', size: 30, missing: 'unknown' } }
                };
                try {
                    data = await doFetch(body);
                } catch (e2) {
                    delete body.aggs;
                    data = await doFetch(body);
                }
            } else {
                throw aggErr;
            }
        }

        const hits = data.hits?.hits || [];
        const total = data.hits?.total?.value ?? data.hits?.total ?? 0;
        searchState.total = total;

        const resultsEl = document.getElementById('results');
        const toolbar = document.getElementById('searchToolbar');

        if (reset) {
            if (toolbar) toolbar.classList.remove('hidden');
            updateToolbarUI();

            if (hits.length === 0) {
                // 无结果时推荐热搜词，点击直接搜索
                const hotList = await fetchTopHotWords();
                const hotChips = (hotList || []).slice(0, 6).map(item =>
                    `<button type="button" class="hot-chip" data-word="${escapeHtml(item.keyword)}">${escapeHtml(item.keyword)}</button>`
                ).join('');
                resultsEl.innerHTML = `
                <div class="text-center py-20">
                  <div class="inline-flex items-center justify-center w-16 h-16 rounded-full border border-purple-800/50 bg-void-900 mb-4">
                    <svg class="w-8 h-8 text-purple-600/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/>
                    </svg>
                  </div>
                  <p class="text-slate-500">虚空中未发现匹配「${escapeHtml(q)}」的信号</p>
                  <p class="text-xs text-slate-600 mt-2">可尝试调整语法、放宽时间范围或清除筛选</p>
                  ${hotChips ? `<div class="mt-6"><p class="text-[11px] uppercase tracking-wider text-slate-600 mb-3">大家都在搜</p><div class="flex flex-wrap items-center justify-center gap-2">${hotChips}</div></div>` : ''}
                </div>`;
                resultsEl.querySelectorAll('.hot-chip').forEach(btn => {
                    btn.addEventListener('click', () => {
                        const word = btn.dataset.word;
                        if (!word) return;
                        document.getElementById('queryInput').value = word;
                        saveOrUpdateHotWord(word);
                        doSearch();
                    });
                });
                searchState.exhausted = true;
                setStatus('');
                return;
            }
            resultsEl.innerHTML = `<div id="resultsMeta" class="text-xs text-purple-500/70 tracking-wider mb-4 uppercase">探测到 ${total} 条信号 · 已显示 ${Math.min(hits.length, total)} 条</div><div id="resultsList" class="space-y-3"></div>`;
        }

        const listEl = document.getElementById('resultsList') || resultsEl;
        const frag = document.createDocumentFragment();
        const tmp = document.createElement('div');
        hits.forEach(hit => {
            tmp.innerHTML = buildHitCard(hit);
            frag.appendChild(tmp.firstElementChild);
        });
        listEl.appendChild(frag);

        searchState.from += hits.length;
        if (searchState.from >= total || hits.length < PAGE_SIZE) {
            searchState.exhausted = true;
        }

        const meta = document.getElementById('resultsMeta');
        if (meta) {
            meta.textContent = `探测到 ${total} 条信号 · 已显示 ${Math.min(searchState.from, total)} 条`;
        }

        setStatus('');
    } catch (err) {
        console.error(err);
        // 若 .keyword 聚合失败，尝试不带 aggs 重试一次（仅 reset 时）
        if (reset && err.message && err.message.includes('keyword')) {
            console.warn('username.keyword 不可用，降级重试');
        }
        setStatus('探测失败：' + err.message, 'error');
    } finally {
        searchState.loading = false;
        if (btn) btn.disabled = false;
        updateLoadMoreUI();
    }
}

async function doSearch() {
    const index = getIndex();
    const q = document.getElementById('queryInput').value.trim();

    if (!index) { setStatus('请先指定索引节点', 'error'); return; }
    if (!q) { setStatus('请输入探测关键词', 'error'); return; }

    hideSuggestions();

    // 保留当前排序与筛选，只重置分页
    const prevSort = searchState.sort || 'score';
    const prevFilters = searchState.filters || { timeRange: 'all', username: '', hasImage: false };

    searchState = {
        query: q,
        from: 0,
        total: 0,
        loading: false,
        exhausted: false,
        sort: prevSort,
        filters: { ...prevFilters },
        availableUsers: searchState.availableUsers || []
    };

    setStatus('正在探测虚空…', 'loading');
    document.getElementById('results').innerHTML = '';
    const oldSentinel = document.getElementById('loadMoreSentinel');
    if (oldSentinel) oldSentinel.remove();

    await fetchSearchPage(true);
}

/** 重新执行当前搜索（排序/筛选变更时调用） */
async function reSearch() {
    if (!searchState.query) return;
    searchState.from = 0;
    searchState.exhausted = false;
    searchState.loading = false;
    document.getElementById('results').innerHTML = '';
    const oldSentinel = document.getElementById('loadMoreSentinel');
    if (oldSentinel) oldSentinel.remove();
    setStatus('正在重新探测…', 'loading');
    await fetchSearchPage(true);
}

// ---- 排序 / 筛选 UI 控制 ----

function setSort(mode) {
    if (searchState.sort === mode) return;
    searchState.sort = mode;
    updateToolbarUI();
    reSearch();
}

function setTimeFilter(range) {
    if (searchState.filters.timeRange === range) return;
    searchState.filters.timeRange = range;
    updateToolbarUI();
    reSearch();
}

function setUsernameFilter(val) {
    searchState.filters.username = val || '';
    updateToolbarUI();
    reSearch();
}

function setHasImageFilter(checked) {
    searchState.filters.hasImage = !!checked;
    updateToolbarUI();
    reSearch();
}

function clearAllFilters() {
    searchState.filters = { timeRange: 'all', username: '', hasImage: false };
    const sel = document.getElementById('usernameFilter');
    if (sel) sel.value = '';
    const cb = document.getElementById('hasImageFilter');
    if (cb) cb.checked = false;
    updateToolbarUI();
    reSearch();
}

function updateToolbarUI() {
    // 排序芯片
    document.querySelectorAll('.sort-chip').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.sort === searchState.sort);
    });
    // 时间筛选芯片
    document.querySelectorAll('.filter-chip[data-filter="time"]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.value === searchState.filters.timeRange);
    });
    // 清除按钮
    const hasFilter = searchState.filters.timeRange !== 'all'
        || !!searchState.filters.username
        || searchState.filters.hasImage;
    const clearBtn = document.getElementById('clearFiltersBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !hasFilter);
}

// 滚动加载
let scrollTick = false;
window.addEventListener('scroll', () => {
    if (scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(() => {
        scrollTick = false;
        if (searchState.loading || searchState.exhausted || !searchState.query) return;
        const sentinel = document.getElementById('loadMoreSentinel');
        if (!sentinel) return;
        const rect = sentinel.getBoundingClientRect();
        if (rect.top < window.innerHeight + 120) {
            fetchSearchPage(false);
        }
    });
}, { passive: true });

function openDetailFromEl(el) {
    try {
        const hit = JSON.parse(decodeURIComponent(el.dataset.hit));
        openDetail(hit);
    } catch (e) {
        console.error(e);
        alert('无法解析档案数据');
    }
}

function openDetail(hit) {
    currentDoc = hit;
    const src = hit._source || {};
    document.getElementById('d-id').textContent = src.id || hit._id || '-';
    document.getElementById('d-username').textContent = src.username || '-';
    document.getElementById('d-time').textContent = src.time || '-';
    const fragEl = document.getElementById('d-fragments');
    fragEl.innerHTML = renderMarkdown(src.fragments || '');
    fragEl.classList.add('md-body');
    document.getElementById('detailModal').classList.remove('hidden');
}

function closeDetail() {
    document.getElementById('detailModal').classList.add('hidden');
    currentDoc = null;
}

// ============ 全屏 ============

function toggleFullscreen() {
    if (!currentDoc) return;
    const modal = document.getElementById('fullscreenModal');
    if (modal.classList.contains('hidden')) {
        openFullscreen();
    } else {
        closeFullscreen();
    }
}

function openFullscreen() {
    if (!currentDoc) return;
    const src = currentDoc._source || {};
    document.getElementById('fs-id').textContent = src.id || currentDoc._id || '-';
    document.getElementById('fs-username').textContent = src.username || '-';
    document.getElementById('fs-time').textContent = src.time || '-';
    const fragEl = document.getElementById('fs-fragments');
    fragEl.innerHTML = renderMarkdown(src.fragments || '');
    fragEl.classList.add('md-body');
    document.getElementById('fullscreenModal').classList.remove('hidden');
}

function closeFullscreen() {
    document.getElementById('fullscreenModal').classList.add('hidden');
}

document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
        const fsModal = document.getElementById('fullscreenModal');
        if (!fsModal.classList.contains('hidden')) {
            closeFullscreen();
        }
        hideSuggestions();
    }
});

// ==========================================================================
// 联想词下拉列表
// ==========================================================================

let suggestionTimeout = null;
let selectedSuggestionIndex = -1;

/** 创建或获取联想词下拉容器 */
function getSuggestionContainer() {
    let container = document.getElementById('suggestionContainer');
    if (!container) {
        container = document.createElement('div');
        container.id = 'suggestionContainer';
        container.className = 'suggestion-dropdown hidden';
        const input = document.getElementById('queryInput');
        // 将容器直接作为输入框同级元素插入到父节点（即 .relative flex-1 容器内）
        if (input && input.parentNode) {
            input.parentNode.appendChild(container);
        }
    }
    return container;
}

/** 渲染联想词列表 */
function renderSuggestions(suggestions, query) {
    const container = getSuggestionContainer();

    if (!suggestions || suggestions.length === 0 || !query || query.trim() === '') {
        container.classList.add('hidden');
        container.innerHTML = '';
        selectedSuggestionIndex = -1;
        return;
    }

    // 过滤掉与输入完全相同的词
    const filtered = suggestions.filter(s => s.toLowerCase() !== query.trim().toLowerCase());
    if (filtered.length === 0) {
        container.classList.add('hidden');
        container.innerHTML = '';
        selectedSuggestionIndex = -1;
        return;
    }

    // 构建列表 HTML
    let html = '';
    const lowerQuery = query.trim().toLowerCase();
    filtered.forEach((word, index) => {
        const lowerWord = word.toLowerCase();
        const matchIndex = lowerWord.indexOf(lowerQuery);
        let displayWord = escapeHtml(word);
        if (matchIndex !== -1) {
            const before = escapeHtml(word.substring(0, matchIndex));
            const matched = escapeHtml(word.substring(matchIndex, matchIndex + lowerQuery.length));
            const after = escapeHtml(word.substring(matchIndex + lowerQuery.length));
            displayWord = `${before}<strong>${matched}</strong>${after}`;
        }
        html += `<div class="suggestion-item" data-index="${index}" data-word="${escapeHtml(word)}">${displayWord}</div>`;
    });

    container.innerHTML = html;
    container.classList.remove('hidden');

    // 清除 JS 动态计算的 fixed 样式，改由 CSS (Absolute) 完全接管
    container.style.position = '';
    container.style.top = '';
    container.style.left = '';
    container.style.width = '';

    // 事件监听：点击联想词
    container.querySelectorAll('.suggestion-item').forEach(el => {
        el.addEventListener('mousedown', function(e) {
            e.preventDefault();
            const word = this.dataset.word;
            if (word) {
                document.getElementById('queryInput').value = word;
                container.classList.add('hidden');
                saveOrUpdateHotWord(word);
                doSearch();
            }
        });
        el.addEventListener('mouseenter', function() {
            const idx = parseInt(this.dataset.index);
            if (!isNaN(idx)) {
                selectedSuggestionIndex = idx;
                container.querySelectorAll('.suggestion-item').forEach(item => {
                    item.classList.toggle('active', parseInt(item.dataset.index) === idx);
                });
            }
        });
    });

    selectedSuggestionIndex = -1;
}

/** 隐藏联想词列表 */
function hideSuggestions() {
    const container = getSuggestionContainer();
    container.classList.add('hidden');
    container.innerHTML = '';
    selectedSuggestionIndex = -1;
}

/** 键盘导航支持（在输入框 keydown 中调用） */
function handleSuggestionKeydown(e) {
    const container = getSuggestionContainer();
    if (container.classList.contains('hidden')) return;

    const items = container.querySelectorAll('.suggestion-item');
    if (!items.length) return;

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedSuggestionIndex = Math.min(selectedSuggestionIndex + 1, items.length - 1);
        updateSuggestionHighlight(items);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedSuggestionIndex = Math.max(selectedSuggestionIndex - 1, -1);
        updateSuggestionHighlight(items);
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (selectedSuggestionIndex >= 0 && selectedSuggestionIndex < items.length) {
            const word = items[selectedSuggestionIndex].dataset.word;
            if (word) {
                document.getElementById('queryInput').value = word;
                hideSuggestions();
                doSearch();
            }
        }
    } else if (e.key === 'Escape') {
        hideSuggestions();
    }
}

function updateSuggestionHighlight(items) {
    items.forEach((item, index) => {
        item.classList.toggle('active', index === selectedSuggestionIndex);
    });
    if (selectedSuggestionIndex >= 0 && items[selectedSuggestionIndex]) {
        items[selectedSuggestionIndex].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
}

// ==========================================================================
// 联想词 API
// ==========================================================================

async function fetchHotWordSuggestions(query) {
    if (!query || query.trim() === '') return [];

    try {
        const response = await fetch(`${ES_BASE}/gz_hot_word/_search`, {
            method: 'POST',
            headers: esHeaders(),
            body: JSON.stringify({
                size: 5,
                query: {
                    multi_match: {
                        query: query,
                        type: "bool_prefix",
                        fields: [
                            "keyword",
                            "keyword._2gram",
                            "keyword._3gram"
                        ]
                    }
                },
                sort: [
                    { "times": { "order": "desc" } }
                ]
            })
        });

        if (!response.ok) return [];
        const data = await response.json();
        return data.hits.hits.map(hit => hit._source.keyword);
    } catch (err) {
        console.error('Error fetching suggestions:', err);
        return [];
    }
}

// ==========================================================================
// 热搜榜（无输入时默认展示搜索次数最多的 10 条）
// ==========================================================================

const HOT_WORDS_SIZE = 10;
const HOT_WORDS_TTL = 60 * 1000; // 缓存 60 秒，避免频繁查询
let hotWordsCache = null;
let hotWordsCacheTime = 0;

async function fetchTopHotWords(force = false) {
    if (!force && hotWordsCache && Date.now() - hotWordsCacheTime < HOT_WORDS_TTL) {
        return hotWordsCache;
    }
    try {
        const response = await fetch(`${ES_BASE}/gz_hot_word/_search`, {
            method: 'POST',
            headers: esHeaders(),
            body: JSON.stringify({
                size: HOT_WORDS_SIZE,
                query: { match_all: {} },
                sort: [{ times: { order: 'desc' } }]
            })
        });
        if (!response.ok) return hotWordsCache || [];
        const data = await response.json();
        const list = (data.hits?.hits || [])
            .map(hit => ({
                keyword: hit._source?.keyword || '',
                times: hit._source?.times || 0
            }))
            .filter(item => item.keyword);
        hotWordsCache = list;
        hotWordsCacheTime = Date.now();
        return list;
    } catch (err) {
        console.warn('Failed to fetch hot words:', err);
        return hotWordsCache || [];
    }
}

/** 渲染热搜榜下拉（复用联想词容器） */
function renderHotList(list) {
    const container = getSuggestionContainer();
    if (!list || !list.length) {
        hideSuggestions();
        return;
    }

    let html = '<div class="suggestion-hot-header">🔥 热搜榜</div>';
    list.forEach((item, index) => {
        const rank = index + 1;
        html += `
        <div class="suggestion-item hot-item${rank <= 3 ? ' hot-top' : ''}" data-index="${index}" data-word="${escapeHtml(item.keyword)}">
            <span class="hot-rank hot-rank-${rank}">${rank}</span>
            <span class="hot-word">${escapeHtml(item.keyword)}</span>
            <span class="hot-count">${escapeHtml(String(item.times))} 次</span>
        </div>`;
    });

    container.innerHTML = html;
    container.classList.remove('hidden');
    selectedSuggestionIndex = -1;

    container.querySelectorAll('.suggestion-item').forEach(el => {
        el.addEventListener('mousedown', function (e) {
            e.preventDefault();
            const word = this.dataset.word;
            if (word) {
                document.getElementById('queryInput').value = word;
                hideSuggestions();
                saveOrUpdateHotWord(word);
                doSearch();
            }
        });
        el.addEventListener('mouseenter', function () {
            const idx = parseInt(this.dataset.index);
            if (!isNaN(idx)) {
                selectedSuggestionIndex = idx;
                container.querySelectorAll('.suggestion-item').forEach(item => {
                    item.classList.toggle('active', parseInt(item.dataset.index) === idx);
                });
            }
        });
    });
}

/** 展示热搜榜（仅在输入为空时生效） */
async function showHotWords() {
    const list = await fetchTopHotWords();
    // 等待期间用户可能已经输入内容，此时交给普通联想处理
    const input = document.getElementById('queryInput');
    if (input && input.value.trim()) return;
    renderHotList(list);
}

async function saveOrUpdateHotWord(keyword) {
    const trimmed = keyword.trim();
    if (!trimmed) return;

    const docId = encodeURIComponent(trimmed.toLowerCase());

    try {
        fetch(`${ES_BASE}/gz_hot_word/_update/${docId}?refresh=true`, {
            method: 'POST',
            headers: esHeaders(),
            body: JSON.stringify({
                script: {
                    source: "ctx._source.times += 1",
                    lang: "painless"
                },
                upsert: {
                    id: docId,
                    keyword: trimmed,
                    times: 1
                }
            })
        }).then(res => {
            if (res.ok) {
                // 热度已变化，使缓存失效，下次展示热搜榜时重新拉取最新排名
                hotWordsCacheTime = 0;
            } else {
                console.warn('Failed to record hot word status:', res.statusText);
            }
        }).catch(err => console.error('Error recording hot word:', err));
    } catch (e) {
        console.error('Asynchronous save failed:', e);
    }
}

// ==========================================================================
// 初始化联想词事件
// ==========================================================================

document.addEventListener('DOMContentLoaded', () => {
    const queryInput = document.getElementById('queryInput');
    if (!queryInput) return;

    // 处理 Enter 键
    queryInput.addEventListener('keydown', (e) => {
        handleSuggestionKeydown(e);

        if (e.key === 'Enter') {
            if (!getSuggestionContainer().classList.contains('hidden') && selectedSuggestionIndex >= 0) {
                return;
            }
            const val = queryInput.value.trim();
            if (val) {
                saveOrUpdateHotWord(val);
            }
        }
    });

    // 防抖输入处理
    let debounceTimer;
    queryInput.addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        const query = e.target.value.trim();

        if (!query) {
            showHotWords();
            return;
        }

        debounceTimer = setTimeout(async () => {
            try {
                const suggestions = await fetchHotWordSuggestions(query);
                renderSuggestions(suggestions, query);
            } catch (err) {
                console.error('Error fetching suggestions:', err);
                hideSuggestions();
            }
        }, 200);
    });

    // 输入框获得焦点时：有内容走联想，无内容显示热搜榜
    queryInput.addEventListener('focus', async (e) => {
        const query = e.target.value.trim();
        if (query) {
            const container = getSuggestionContainer();
            if (container.classList.contains('hidden') || container.innerHTML === '') {
                try {
                    const suggestions = await fetchHotWordSuggestions(query);
                    renderSuggestions(suggestions, query);
                } catch (err) {
                    console.error('Error fetching suggestions on focus:', err);
                }
            }
        } else {
            showHotWords();
        }
    });

    // 页面加载：预热热搜缓存（不自动展开面板，聚焦/点击输入框时展示）
    fetchTopHotWords();

    // 点击其他地方隐藏联想词
    document.addEventListener('click', (e) => {
        const container = getSuggestionContainer();
        const input = document.getElementById('queryInput');
        if (container && !container.contains(e.target) && e.target !== input) {
            hideSuggestions();
        }
    });
});

// ==========================================================================
// 可视化编辑器（图片以真实 <img> 展示，存储仍为 MD + base64）
// ==========================================================================

let editorMode = 'visual'; // 'visual' | 'source'

function getVisualEl() {
    return document.getElementById('f-fragments-visual');
}

function getSourceEl() {
    return document.getElementById('f-fragments');
}

/** 将可视化 DOM 转为 Markdown（含 base64 图片） */
function visualToMarkdown(root) {
    if (!root) return '';

    function walk(node) {
        if (node.nodeType === Node.TEXT_NODE) {
            return node.textContent || '';
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return '';

        const tag = node.tagName.toLowerCase();
        const children = Array.from(node.childNodes).map(walk).join('');

        switch (tag) {
            case 'br':
                return '\n';
            case 'img': {
                const src = node.getAttribute('src') || '';
                const alt = node.getAttribute('alt') || 'image';
                return `![${alt}](${src})`;
            }
            case 'strong':
            case 'b':
                return `**${children}**`;
            case 'em':
            case 'i':
                return `*${children}*`;
            case 'del':
            case 's':
                return `~~${children}~~`;
            case 'code':
                if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
                    return children;
                }
                return '`' + children + '`';
            case 'pre': {
                const code = node.querySelector('code');
                const text = code ? code.textContent : node.textContent;
                return '\n```\n' + (text || '').replace(/\n$/, '') + '\n```\n';
            }
            case 'a': {
                const href = node.getAttribute('href') || '';
                return `[${children}](${href})`;
            }
            case 'h1': return `\n# ${children}\n`;
            case 'h2': return `\n## ${children}\n`;
            case 'h3': return `\n### ${children}\n`;
            case 'h4': return `\n#### ${children}\n`;
            case 'blockquote': {
                return '\n' + children.split('\n').map(l => '> ' + l).join('\n') + '\n';
            }
            case 'li': {
                const parent = node.parentElement && node.parentElement.tagName.toLowerCase();
                if (parent === 'ol') {
                    return `1. ${children.trim()}\n`;
                }
                return `- ${children.trim()}\n`;
            }
            case 'ul':
            case 'ol':
                return '\n' + children + '\n';
            case 'p':
            case 'div':
                return children + (children.endsWith('\n') ? '' : '\n');
            case 'hr':
                return '\n---\n';
            case 'table':
                return '\n' + children + '\n';
            case 'tr':
                return '| ' + Array.from(node.children).map(c => walk(c).trim()).join(' | ') + ' |\n';
            case 'th':
            case 'td':
                return children;
            case 'thead':
            case 'tbody':
                return children;
            default:
                return children;
        }
    }

    let md = walk(root);
    md = md.replace(/\n{3,}/g, '\n\n').trim();
    return md;
}

/** 从 Markdown 填充可视化编辑器 */
function markdownToVisual(md) {
    const visual = getVisualEl();
    if (!visual) return;
    const html = renderMarkdown(md || '');
    visual.innerHTML = html || '<p><br></p>';
    visual.querySelectorAll('img').forEach(img => {
        img.setAttribute('contenteditable', 'false');
        img.title = '选中后按 Delete 可删除';
        img.style.maxWidth = '100%';
        img.style.borderRadius = '8px';
        img.style.margin = '0.5em 0';
        img.style.cursor = 'pointer';
    });
}

/** 同步：visual → source textarea */
function syncVisualToSource() {
    const visual = getVisualEl();
    const source = getSourceEl();
    if (!visual || !source) return;
    source.value = visualToMarkdown(visual);
}

/** 同步：source → visual */
function syncSourceToVisual() {
    const source = getSourceEl();
    markdownToVisual(source ? source.value : '');
}

function setEditorMode(mode) {
    editorMode = mode;
    const visual = getVisualEl();
    const source = getSourceEl();
    const btn = document.getElementById('mdPreviewToggle');
    const toolbar = document.getElementById('mdToolbar');

    if (!visual || !source) return;

    if (mode === 'visual') {
        markdownToVisual(source.value);
        visual.classList.remove('hidden');
        source.classList.add('hidden');
        if (btn) {
            btn.textContent = '源码';
            btn.title = '查看 / 编辑 Markdown 源码';
        }
        if (toolbar) toolbar.classList.remove('opacity-50', 'pointer-events-none');
    } else {
        syncVisualToSource();
        visual.classList.add('hidden');
        source.classList.remove('hidden');
        source.focus();
        if (btn) {
            btn.textContent = '可视化';
            btn.title = '返回可视化编辑（图片以真实图片显示）';
        }
    }
}

function toggleMdPreview() {
    setEditorMode(editorMode === 'visual' ? 'source' : 'visual');
}

function showForm(edit = false) {
    isEditMode = edit;
    document.getElementById('formTitle').textContent = edit ? '修改档案' : '新增档案';
    document.getElementById('formSubmitBtn').textContent = edit ? '覆写' : '写入';

    const source = getSourceEl();

    if (edit && currentDoc) {
        const src = currentDoc._source || {};
        document.getElementById('f-es-id').value = currentDoc._id;
        document.getElementById('f-id').value = src.id || '';
        document.getElementById('f-username').value = src.username || '';
        document.getElementById('f-time').value = src.time || '';
        if (source) source.value = src.fragments || '';
    } else {
        document.getElementById('f-es-id').value = '';
        document.getElementById('f-id').value = '';
        document.getElementById('f-username').value = '';
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        document.getElementById('f-time').value =
            `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        if (source) source.value = '';
    }

    setEditorMode('visual');
    document.getElementById('formModal').classList.remove('hidden');
}

function closeForm() {
    document.getElementById('formModal').classList.add('hidden');
}

function editCurrent() {
    closeFullscreen();
    showForm(true);
    closeDetail();
}

async function submitForm(e) {
    e.preventDefault();
    const index = getIndex();
    if (!index) { alert('请先指定索引节点'); return; }

    if (editorMode === 'visual') {
        syncVisualToSource();
    }

    const esId = document.getElementById('f-es-id').value;
    const body = {
        id: document.getElementById('f-id').value.trim() || undefined,
        username: document.getElementById('f-username').value.trim() || undefined,
        time: document.getElementById('f-time').value.trim() || undefined,
        fragments: getSourceEl().value
    };
    Object.keys(body).forEach(k => body[k] === undefined && delete body[k]);

    if (!body.fragments || !body.fragments.trim()) {
        alert('请填写载荷内容');
        return;
    }

    const btn = document.getElementById('formSubmitBtn');
    btn.disabled = true;
    btn.textContent = '传输中…';

    try {
        if (isEditMode && esId) {
            const res = await fetch(`${ES_BASE}/${encodeURIComponent(index)}/_update/${encodeURIComponent(esId)}?refresh=true`, {
                method: 'POST',
                headers: esHeaders(),
                body: JSON.stringify({ doc: body })
            });
            if (!res.ok) throw new Error(await res.text());
        } else {
            const customId = document.getElementById('f-id').value.trim();
            const url = customId
                ? `${ES_BASE}/${encodeURIComponent(index)}/_doc/${encodeURIComponent(customId)}?refresh=true`
                : `${ES_BASE}/${encodeURIComponent(index)}/_doc?refresh=true`;
            const method = customId ? 'PUT' : 'POST';
            const res = await fetch(url, {
                method,
                headers: esHeaders(),
                body: JSON.stringify(body)
            });
            if (!res.ok) throw new Error(await res.text());
        }

        closeForm();
        setStatus(isEditMode ? '档案已覆写' : '档案已写入虚空', 'success');
        if (document.getElementById('queryInput').value.trim()) doSearch();
    } catch (err) {
        console.error(err);
        alert('操作失败：' + err.message);
    } finally {
        btn.disabled = false;
        btn.textContent = isEditMode ? '覆写' : '写入';
    }
}

async function deleteCurrent() {
    if (!currentDoc) return;
    if (!confirm('确认将此档案抹除？此操作不可逆转。')) return;

    const index = getIndex();
    if (!index) { alert('请先指定索引节点'); return; }

    try {
        const res = await fetch(
            `${ES_BASE}/${encodeURIComponent(index)}/_doc/${encodeURIComponent(currentDoc._id)}?refresh=true`,
            { method: 'DELETE', headers: esHeaders() }
        );
        if (!res.ok) throw new Error(await res.text());

        closeDetail();
        setStatus('档案已抹除', 'success');
        if (document.getElementById('queryInput').value.trim()) {
            doSearch();
        } else {
            document.getElementById('results').innerHTML = '';
        }
    } catch (err) {
        console.error(err);
        alert('抹除失败：' + err.message);
    }
}

// ==========================================================================
// Markdown 工具栏
// ==========================================================================

function insertMd(before, after = '', placeholder = '') {
    if (editorMode === 'source') {
        const ta = getSourceEl();
        if (!ta) return;
        ta.focus();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const value = ta.value;
        const selected = value.substring(start, end) || placeholder;
        const newText = before + selected + after;
        ta.value = value.substring(0, start) + newText + value.substring(end);
        const selStart = start + before.length;
        ta.setSelectionRange(selStart, selStart + selected.length);
        ta.focus();
        return;
    }

    const visual = getVisualEl();
    if (!visual) return;
    visual.focus();

    if (before === '**' && after === '**') { document.execCommand('bold'); return; }
    if (before === '*' && after === '*') { document.execCommand('italic'); return; }
    if (before === '~~' && after === '~~') { document.execCommand('strikeThrough'); return; }
    if (before === '`') {
        document.execCommand('insertHTML', false, '<code>' + (window.getSelection().toString() || placeholder || 'code') + '</code>');
        return;
    }

    const sel = window.getSelection();
    const text = (sel && !sel.isCollapsed ? sel.toString() : placeholder) || '';
    document.execCommand('insertText', false, before + text + after);
}

function mdBold()      { insertMd('**', '**', '粗体文字'); }
function mdItalic()    { insertMd('*', '*', '斜体文字'); }
function mdStrike()    { insertMd('~~', '~~', '删除线'); }
function mdCode()      { insertMd('`', '`', 'code'); }
function mdCodeBlock() {
    if (editorMode === 'visual') {
        document.execCommand('insertHTML', false, '<pre><code>代码块</code></pre><p><br></p>');
    } else {
        insertMd('```\n', '\n```', '代码块');
    }
}
function mdQuote() {
    if (editorMode === 'visual') {
        document.execCommand('formatBlock', false, 'blockquote');
    } else {
        insertMd('> ', '', '引用内容');
    }
}
function mdH1() {
    if (editorMode === 'visual') document.execCommand('formatBlock', false, 'h1');
    else insertMd('# ', '', '一级标题');
}
function mdH2() {
    if (editorMode === 'visual') document.execCommand('formatBlock', false, 'h2');
    else insertMd('## ', '', '二级标题');
}
function mdH3() {
    if (editorMode === 'visual') document.execCommand('formatBlock', false, 'h3');
    else insertMd('### ', '', '三级标题');
}
function mdUl() {
    if (editorMode === 'visual') document.execCommand('insertUnorderedList');
    else insertMd('- ', '', '列表项');
}
function mdOl() {
    if (editorMode === 'visual') document.execCommand('insertOrderedList');
    else insertMd('1. ', '', '有序列表');
}
function mdLink() {
    const url = prompt('链接地址：', 'https://');
    if (!url) return;
    if (editorMode === 'visual') {
        const text = window.getSelection().toString() || '链接文字';
        document.execCommand('insertHTML', false, `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>`);
    } else {
        insertMd('[', `](${url})`, '链接文字');
    }
}
function mdImage() {
    if (editorMode === 'source') {
        insertMd('![', '](https://)', '图片描述');
    } else {
        const url = prompt('图片 URL（或使用 📷 上传 / 粘贴本地图）：', 'https://');
        if (!url) return;
        document.execCommand('insertHTML', false, `<img src="${escapeHtml(url)}" alt="image" style="max-width:100%;border-radius:8px;margin:0.5em 0;">`);
    }
}
function mdHr() {
    if (editorMode === 'visual') {
        document.execCommand('insertHTML', false, '<hr><p><br></p>');
    } else {
        insertMd('\n---\n', '', '');
    }
}
function mdTable() {
    if (editorMode === 'visual') {
        document.execCommand('insertHTML', false,
            '<table><thead><tr><th>列1</th><th>列2</th><th>列3</th></tr></thead>' +
            '<tbody><tr><td>内容</td><td>内容</td><td>内容</td></tr></tbody></table><p><br></p>');
    } else {
        insertMd('| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n', '', '');
    }
}

// ==========================================================================
// 图片粘贴 / 拖拽
// ==========================================================================

const MD_IMAGE_MAX_WIDTH = 1280;
const MD_IMAGE_JPEG_QUALITY = 0.85;

function fileToBase64DataUrl(file) {
    return new Promise((resolve, reject) => {
        if (!file || !file.type.startsWith('image/')) {
            reject(new Error('不是图片文件'));
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.onload = () => {
            const dataUrl = reader.result;
            if (file.type === 'image/gif' || file.size < 80 * 1024) {
                resolve(dataUrl);
                return;
            }
            const img = new Image();
            img.onload = () => {
                let { width, height } = img;
                if (width > MD_IMAGE_MAX_WIDTH || height > MD_IMAGE_MAX_WIDTH) {
                    const ratio = Math.min(MD_IMAGE_MAX_WIDTH / width, MD_IMAGE_MAX_WIDTH / height);
                    width = Math.round(width * ratio);
                    height = Math.round(height * ratio);
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                const hasAlpha = file.type === 'image/png';
                const outType = hasAlpha ? 'image/png' : 'image/jpeg';
                const quality = hasAlpha ? undefined : MD_IMAGE_JPEG_QUALITY;
                try {
                    resolve(canvas.toDataURL(outType, quality));
                } catch (e) {
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        };
        reader.readAsDataURL(file);
    });
}

function insertImageIntoEditor(dataUrl, alt = 'image') {
    if (editorMode === 'source') {
        setEditorMode('visual');
    }
    const visual = getVisualEl();
    if (!visual) return;
    visual.focus();

    const imgHtml = `<img src="${dataUrl}" alt="${escapeHtml(alt)}" style="max-width:100%;border-radius:8px;margin:0.5em 0;cursor:pointer;" contenteditable="false" title="选中后按 Delete 可删除"><p><br></p>`;
    document.execCommand('insertHTML', false, imgHtml);
    syncVisualToSource();
}

async function handleImageFiles(files) {
    const list = Array.from(files || []).filter(f => f.type && f.type.startsWith('image/'));
    if (!list.length) return;

    const statusHint = document.getElementById('mdImageStatus');
    if (statusHint) {
        statusHint.textContent = list.length > 1 ? `正在处理 ${list.length} 张图片…` : '正在处理图片…';
        statusHint.classList.remove('hidden');
    }

    try {
        for (const file of list) {
            const dataUrl = await fileToBase64DataUrl(file);
            const name = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
            insertImageIntoEditor(dataUrl, name);
        }
    } catch (err) {
        console.error(err);
        alert('图片处理失败：' + (err.message || err));
    } finally {
        if (statusHint) {
            statusHint.textContent = '';
            statusHint.classList.add('hidden');
        }
    }
}

function onEditorPaste(e) {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;

    const imageItems = [];
    for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.startsWith('image/')) {
            imageItems.push(items[i]);
        }
    }
    if (!imageItems.length) return;

    e.preventDefault();
    const files = imageItems.map(it => it.getAsFile()).filter(Boolean);
    handleImageFiles(files);
}

function onEditorDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.classList.add('md-drop-active');
}

function onEditorDragLeave(e) {
    e.preventDefault();
    e.currentTarget.classList.remove('md-drop-active');
}

function onEditorDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.classList.remove('md-drop-active');
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) {
        handleImageFiles(files);
    }
}

function mdUploadImage() {
    const input = document.getElementById('mdImageFileInput');
    if (input) input.click();
}

function onMdImageFileChange(e) {
    const files = e.target.files;
    if (files && files.length) {
        handleImageFiles(files);
    }
    e.target.value = '';
}

function initMdImageSupport() {
    const visual = getVisualEl();
    const source = getSourceEl();

    if (visual && !visual.dataset.mdImageBound) {
        visual.dataset.mdImageBound = '1';
        visual.addEventListener('paste', onEditorPaste);
        visual.addEventListener('dragover', onEditorDragOver);
        visual.addEventListener('dragleave', onEditorDragLeave);
        visual.addEventListener('drop', onEditorDrop);
        visual.addEventListener('input', () => {
            if (editorMode === 'visual') syncVisualToSource();
        });
    }

    if (source && !source.dataset.mdImageBound) {
        source.dataset.mdImageBound = '1';
        source.addEventListener('paste', onEditorPaste);
        source.addEventListener('dragover', onEditorDragOver);
        source.addEventListener('dragleave', onEditorDragLeave);
        source.addEventListener('drop', onEditorDrop);
    }

    const fileInput = document.getElementById('mdImageFileInput');
    if (fileInput && !fileInput.dataset.bound) {
        fileInput.dataset.bound = '1';
        fileInput.addEventListener('change', onMdImageFileChange);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMdImageSupport);
} else {
    initMdImageSupport();
}