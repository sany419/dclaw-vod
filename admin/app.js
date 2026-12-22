/* DClaw 影库 · 管理后台（纯原生 JS，无构建依赖） */
(function () {
  'use strict';

  var state = {
    user: null,
    categories: [],
    sources: [],
    videoFilter: { keyword: '', status: '', category: '', source: '', page: 1, size: 20, merge: true },
    modalSave: null,
  };

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(msg, isErr) {
    var box = $('#toast');
    box.textContent = msg;
    box.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(box._t);
    box._t = setTimeout(function () { box.className = 'toast hidden'; }, 3200);
  }

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          // 登录接口本身返回的 401（用户名/密码错误）要保留后端原话；
          // 其余接口的 401 才是「登录过期」，提示去登录。
          const msg = data.error || '登录已过期，请重新登录';
          if (!data.error) showLogin();
          throw new Error(msg);
        }
        if (!data.ok) throw new Error(data.error || ('请求失败（' + res.status + '）'));
        return data.data;
      });
    });
  }

  // ── 登录 ─────────────────────────────────────────────
  function showLogin() {
    $('#shell').classList.add('hidden');
    $('#login').classList.remove('hidden');
    $('#login-pass').value = '';
    $('#login-pass').focus();
  }

  function showShell(user) {
    state.user = user;
    $('#login').classList.add('hidden');
    $('#shell').classList.remove('hidden');
    $('#who').textContent = user ? (user.nickname || user.username) : '';
    route();
  }

  $('#login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = e.target.querySelector('button');
    btn.disabled = true;
    api('/api/auth/login', {
      method: 'POST',
      body: { username: $('#login-user').value.trim(), password: $('#login-pass').value },
    })
      .then(function (d) { $('#login-err').textContent = ''; showShell(d.user); })
      .catch(function (err) { $('#login-err').textContent = err.message; })
      .then(function () { btn.disabled = false; });
  });

  $('#logout').addEventListener('click', function () {
    api('/api/auth/logout', { method: 'POST' }).catch(function () {}).then(showLogin);
  });

  // ── 路由 ─────────────────────────────────────────────
  window.addEventListener('hashchange', route);

  function route() {
    if (!state.user) return;
    if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; } // 离开下载页就别再轮询
    var hash = (location.hash || '#/dashboard').replace(/^#\/?/, '');
    var name = (hash.split('/')[0] || 'dashboard');
    $$('.tabs a').forEach(function (a) { a.classList.toggle('on', a.dataset.tab === name); });
    // 右侧是独立滚动容器，换页时回到顶部（左侧导航因此永远不动）
    var mc = document.querySelector('.main-col');
    if (mc && mc.scrollTop) mc.scrollTop = 0;
    var view = $('#view');
    view.innerHTML = '<p class="muted">加载中…</p>';
    var fn = { dashboard: viewDashboard, videos: viewVideos, categories: viewCategories, sources: viewSources, downloads: viewDownloads, maintenance: viewMaintenance, settings: viewSettings }[name];
    if (!fn) { view.innerHTML = '<div class="empty">页面不存在</div>'; return; }
    fn().catch(function (err) { view.innerHTML = '<div class="empty">' + esc(err.message) + '</div>'; });
  }

  // ── 概览 ─────────────────────────────────────────────
  function viewDashboard() {
    return Promise.all([api('/api/admin/stats'), getCategories(), api('/api/admin/sources')]).then(function (r) {
      var s = r[0], cats = r[1], sources = r[2].items || [];
      var cards = [
        ['影片总数', s.videos], ['已发布', s.published], ['草稿/隐藏', s.drafts],
        ['分类', s.categories], ['集数', s.episodes], ['采集源', s.sources],
        ['收藏', s.favorites], ['播放记录', s.history], ['总播放', s.viewTotal],
      ];
      var recent = s.recent.length
        ? s.recent.map(function (v) {
            return '<tr>' +
              '<td><input type="checkbox" class="rc-sel" value="' + v.id + '" style="width:auto" /></td>' +
              '<td>' + esc(v.title) + '</td><td>' + esc(v.categoryName || '未分类') + '</td>' +
              '<td><span class="pill">' + esc(v.status) + '</span></td>' +
              '<td class="muted">' + esc((v.updated_at || '').replace('T', ' ').slice(0, 16)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="5" class="empty">还没有影片，去「采集」拉一批回来</td></tr>';
      $('#view').innerHTML =
        '<div class="cards">' + cards.map(function (c) {
          return '<div class="card"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div></div>';
        }).join('') + '</div>' +
        '<div class="panel"><div class="row between"><h2 style="margin:0">最近更新</h2>' +
        '<div class="row" style="gap:8px">' +
        '<button class="btn sm" id="d-del-sel" disabled>删除选中</button>' +
        '<button class="btn sm danger" id="d-clean">按条件清理…</button>' +
        '</div></div>' +
        '<table><thead><tr><th style="width:36px"><input type="checkbox" id="d-sel-all" style="width:auto" /></th><th>标题</th><th>分类</th><th>状态</th><th>更新时间</th></tr></thead>' +
        '<tbody>' + recent + '</tbody></table></div>';

      function checkedIds() {
        return $$('.rc-sel:checked').map(function (c) { return Number(c.value); });
      }
      function refreshSel() { $('#d-del-sel').disabled = checkedIds().length === 0; }
      $$('.rc-sel').forEach(function (c) { c.addEventListener('change', refreshSel); });
      var dSelAll = $('#d-sel-all');
      if (dSelAll) dSelAll.addEventListener('change', function () {
        var on = dSelAll.checked;
        $$('.rc-sel').forEach(function (c) { c.checked = on; });
        refreshSel();
      });

      $('#d-del-sel').onclick = function () {
        var ids = checkedIds();
        if (!ids.length) return;
        if (!confirm('确定删除选中的 ' + ids.length + ' 部影片？线路、集数、播放记录会一并删除，不可恢复。')) return;
        api('/api/admin/videos/batch-delete', { method: 'POST', body: { ids: ids } })
          .then(function (d) { toast('已删除 ' + d.deleted + ' 部'); route(); })
          .catch(function (err) { toast(err.message, true); });
      };
      $('#d-clean').onclick = function () { openCleanupModal(cats, sources); };
    });
  }

  /** 按条件清理影片弹窗 */
  function openCleanupModal(cats, sources) {
    var catOpts = ['<option value="">不限</option>'].concat(cats.map(function (c) {
      return '<option value="' + c.id + '">' + esc(c.name) + '</option>';
    })).join('');
    var srcOpts = ['<option value="">不限</option>'].concat(sources.map(function (s) {
      return '<option value="' + s.id + '">' + esc(s.name) + '</option>';
    })).join('');
    var body =
      '<p class="muted">按条件批量删除影片：线路、集数、播放记录、收藏会一并删除，<b>不可恢复</b>。至少设置一个条件。<br>选<b>主分类</b>（如「电影」）会把该分类下所有子分类（动作片、喜剧片…）一起算进去。</p>' +
      '<div class="grid2">' +
      '<div class="field"><span>分类</span><select id="cl-cat">' + catOpts + '</select></div>' +
      '<div class="field"><span>采集来源</span><select id="cl-src">' + srcOpts + '</select></div>' +
      '</div>' +
      '<div class="grid2">' +
      '<div class="field"><span>状态</span><select id="cl-status"><option value="">不限</option>' +
      ['published', 'draft', 'hidden'].map(function (s) {
        return '<option value="' + s + '">' + ({ published: '已发布', draft: '草稿', hidden: '隐藏' }[s]) + '</option>';
      }).join('') + '</select></div>' +
      fieldHtml('更新时间早于（天前，留空不限）', 'cl-days', '', { placeholder: '如 30' }) +
      '</div>' +
      '<div class="row" style="gap:10px;align-items:center">' +
      '<button class="btn" id="cl-preview">统计数量</button><span id="cl-count" class="muted"></span></div>';

    openModal('清理影片', body, function () {
      var payload = {
        status: val('#cl-status'),
        category: val('#cl-cat'),
        source: val('#cl-src'),
        beforeDays: val('#cl-days'),
        confirm: true,
      };
      if (!payload.status && !payload.category && !payload.source && !(Number(payload.beforeDays) > 0)) {
        throw new Error('请至少设置一个清理条件');
      }
      if (!confirm('再次确认：确定按以上条件删除？此操作不可恢复！')) return null;
      return api('/api/admin/videos/batch-delete', { method: 'POST', body: payload })
        .then(function (d) { toast('已清理 ' + d.deleted + ' 部影片'); closeModal(); route(); });
    });

    $('#cl-preview').onclick = function () {
      var qs = '?size=1';
      if (val('#cl-status')) qs += '&status=' + val('#cl-status');
      if (val('#cl-cat')) qs += '&category=' + val('#cl-cat');
      if (val('#cl-src')) qs += '&source=' + val('#cl-src');
      if (val('#cl-days')) qs += '&beforeDays=' + val('#cl-days');
      $('#cl-count').textContent = '统计中…';
      api('/api/admin/videos' + qs)
        .then(function (d) { $('#cl-count').textContent = '符合条件的影片：' + d.total + ' 部'; })
        .catch(function (err) { $('#cl-count').textContent = err.message; });
    };
  }

  // ── 影片 ─────────────────────────────────────────────
  function getCategories(force) {
    if (state.categories.length && !force) return Promise.resolve(state.categories);
    return api('/api/admin/categories').then(function (d) { state.categories = d.items; return d.items; });
  }

  function viewVideos() {
    var f = state.videoFilter;
    var qs = '?page=' + f.page + '&size=' + (f.size || 20);
    if (f.keyword) qs += '&keyword=' + encodeURIComponent(f.keyword);
    if (f.status) qs += '&status=' + f.status;
    if (f.category) qs += '&category=' + f.category;
    if (f.source) qs += '&source=' + f.source;
    // 同片合并：多源同片只显示代表行；按来源筛选时后端会自动忽略这个参数
    if (f.merge !== false) qs += '&dedupe=1';

    return Promise.all([api('/api/admin/videos' + qs), getCategories(), api('/api/admin/sources')]).then(function (r) {
      var d = r[0], cats = r[1], sources = r[2].items || [];
      var opts = ['<option value="">全部分类</option>'].concat(cats.map(function (c) {
        return '<option value="' + c.id + '"' + (String(f.category) === String(c.id) ? ' selected' : '') + '>' + esc(c.name) + '</option>';
      })).join('');
      var srcOpts = ['<option value="">全部来源</option>'].concat(sources.map(function (s) {
        return '<option value="' + s.id + '"' + (String(f.source) === String(s.id) ? ' selected' : '') + '>' + esc(s.name) + '</option>';
      })).join('');
      var catOpts2 = ['<option value="">（设为未分类）</option>'].concat(cats.map(function (c) {
        return '<option value="' + c.id + '">' + esc(c.name) + '</option>';
      })).join('');

      var rows = d.items.length ? d.items.map(function (v) {
        var st = v.status === 'published' ? '<span class="pill ok">已发布</span>'
          : v.status === 'draft' ? '<span class="pill warn">草稿</span>' : '<span class="pill">隐藏</span>';
        return '<tr>' +
          '<td><input type="checkbox" class="vsel" value="' + v.id + '" style="width:auto" /></td>' +
          '<td>' + (v.poster
            ? '<img src="' + esc(v.poster) + '" loading="lazy" onerror="this.onerror=null;this.src=\'/api/poster?title=' + encodeURIComponent(String(v.title || '')) + '\'" />'
            : '<img />') + '</td>' +
          '<td><b>' + esc(v.title) + '</b>' + (v.year ? ' <span class="muted">' + v.year + '</span>' : '') +
          (v.sourceCount > 1 ? ' <span class="pill" title="同一部片在 ' + v.sourceCount + ' 个采集源里各有一条记录，前台已合并成一张卡">' + v.sourceCount + ' 个源</span>' : '') + '</td>' +
          '<td>' + esc(v.categoryName || '未分类') + '</td>' +
          '<td class="muted">' + v.lineCount + ' 线路 / ' + v.episodeCount + ' 集</td>' +
          '<td>' + st + '</td>' +
          '<td class="muted">' + esc((v.updatedAt || '').replace('T', ' ').slice(0, 16)) + '</td>' +
          '<td><div class="actions">' +
          '<button class="btn sm" data-edit="' + v.id + '">编辑</button>' +
          '<button class="btn sm danger" data-del="' + v.id + '" data-title="' + esc(v.title) + '">删除</button>' +
          '</div></td></tr>';
      }).join('') : '<tr><td colspan="8" class="empty">没有匹配的影片</td></tr>';

      $('#view').innerHTML =
        '<div class="panel"><div class="row between">' +
        '<div class="row grow">' +
        '<input id="f-kw" class="grow" style="max-width:280px" placeholder="搜索标题 / 演员 / 采集ID" value="' + esc(f.keyword) + '" />' +
        '<select id="f-status" style="width:120px"><option value="">全部状态</option>' +
        ['published', 'draft', 'hidden'].map(function (s) {
          return '<option value="' + s + '"' + (f.status === s ? ' selected' : '') + '>' + ({ published: '已发布', draft: '草稿', hidden: '隐藏' }[s]) + '</option>';
        }).join('') + '</select>' +
        '<select id="f-cat" style="width:130px">' + opts + '</select>' +
        '<select id="f-src" style="width:130px">' + srcOpts + '</select>' +
        '<label class="mi" style="white-space:nowrap;margin:0"><input type="checkbox" id="f-merge"' +
        (f.merge !== false ? ' checked' : '') + ' /> 同片合并</label>' +
        '<button class="btn" id="f-go">筛选</button>' +
        '</div>' +
        '<button class="btn primary" id="v-add">+ 新增影片</button>' +
        '</div></div>' +
        '<div class="panel"><div class="row" style="gap:8px;margin-bottom:10px">' +
        '<button class="btn danger sm" id="v-bdel" disabled>删除选中</button>' +
        '<select id="v-bcat" style="width:170px">' + catOpts2 + '</select>' +
        '<button class="btn sm" id="v-bcat-go" disabled>设置选中影片的分类</button>' +
        '<span class="muted" id="v-sel-info"></span>' +
        '</div>' +
        '<table><thead><tr><th style="width:36px"><input type="checkbox" id="sel-all" style="width:auto" /></th>' +
        '<th style="width:50px">海报</th><th>标题</th><th>分类</th><th>线路</th><th>状态</th><th>更新</th><th style="width:130px">操作</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table>' +
        '<div class="pager"><span class="muted">共 ' + d.total + (d.totalAll != null ? ' 部（未合并 ' + d.totalAll + ' 条源记录）' : ' 条') + ' · 第 ' + d.page + '/' + Math.max(1, d.pages) + ' 页</span>' +
        '<select id="f-size" style="width:96px"><option value="20">20 / 页</option><option value="50">50 / 页</option><option value="100">100 / 页</option></select>' +
        '<button class="btn sm" id="p-prev"' + (d.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<button class="btn sm" id="p-next"' + (d.page >= d.pages ? ' disabled' : '') + '>下一页</button></div></div>';

      $('#f-go').onclick = function () {
        f.keyword = $('#f-kw').value.trim();
        f.status = $('#f-status').value;
        f.category = $('#f-cat').value;
        f.source = $('#f-src').value;
        f.merge = $('#f-merge') ? $('#f-merge').checked : true;
        f.page = 1;
        route();
      };
      $('#f-kw').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('#f-go').click(); });
      $('#v-add').onclick = function () { openVideoEditor(null); };
      $('#p-prev').onclick = function () { if (f.page > 1) { f.page--; route(); } };
      $('#p-next').onclick = function () { if (f.page < d.pages) { f.page++; route(); } };
      var sizeSel = $('#f-size');
      if (sizeSel) { sizeSel.value = String(f.size || 20); sizeSel.onchange = function () { f.size = Number(this.value) || 20; f.page = 1; route(); }; }

      function checkedIds() {
        return $$('.vsel:checked').map(function (c) { return Number(c.value); });
      }
      function refreshBatch() {
        var n = checkedIds().length;
        $('#v-bdel').disabled = !n;
        $('#v-bcat-go').disabled = !n;
        $('#v-sel-info').textContent = n ? '已选 ' + n + ' 部' : '';
      }
      $('#sel-all').addEventListener('change', function () {
        var on = $('#sel-all').checked;
        $$('.vsel').forEach(function (c) { c.checked = on; });
        refreshBatch();
      });
      $$('.vsel').forEach(function (c) { c.addEventListener('change', refreshBatch); });

      $('#v-bdel').onclick = function () {
        var ids = checkedIds();
        if (!ids.length) return;
        if (!confirm('确定删除选中的 ' + ids.length + ' 部影片？线路、集数、播放记录会一并删除，不可恢复。')) return;
        api('/api/admin/videos/batch-delete', { method: 'POST', body: { ids: ids } })
          .then(function (d) { toast('已删除 ' + d.deleted + ' 部'); route(); })
          .catch(function (err) { toast(err.message, true); });
      };
      $('#v-bcat-go').onclick = function () {
        var ids = checkedIds();
        if (!ids.length) return;
        var catId = $('#v-bcat').value || null;
        var label = catId ? (cats.filter(function (c) { return String(c.id) === catId; })[0] || {}).name : '未分类';
        if (!confirm('把选中的 ' + ids.length + ' 部影片移到「' + label + '」？')) return;
        api('/api/admin/videos/batch-category', { method: 'POST', body: { ids: ids, categoryId: catId } })
          .then(function (d) { toast('已更新 ' + d.updated + ' 部'); route(); })
          .catch(function (err) { toast(err.message, true); });
      };

      $$('[data-edit]').forEach(function (b) { b.onclick = function () { openVideoEditor(Number(b.dataset.edit)); }; });
      $$('[data-del]').forEach(function (b) {
        b.onclick = function () {
          if (!confirm('确定删除《' + b.dataset.title + '》？线路和集数会一并删除。')) return;
          api('/api/admin/videos/' + b.dataset.del, { method: 'DELETE' })
            .then(function () { toast('已删除'); route(); })
            .catch(function (err) { toast(err.message, true); });
        };
      });
    });
  }

  function fieldHtml(label, id, value, opts) {
    opts = opts || {};
    var input = opts.textarea
      ? '<textarea id="' + id + '" rows="' + (opts.rows || 4) + '">' + esc(value) + '</textarea>'
      : '<input id="' + id + '" type="' + (opts.type || 'text') + '" value="' + esc(value) + '"' +
        (opts.placeholder ? ' placeholder="' + esc(opts.placeholder) + '"' : '') + ' />';
    return '<div class="field"><span>' + label + '</span>' + input + '</div>';
  }

  function openVideoEditor(id) {
    Promise.all([
      id ? api('/api/admin/videos/' + id) : Promise.resolve({ video: {}, playLines: [] }),
      getCategories(),
    ]).then(function (r) {
      var v = r[0].video || {};
      var lines = r[0].playLines || [];
      var cats = r[1];
      var catOpts = ['<option value="">未分类</option>'].concat(cats.map(function (c) {
        return '<option value="' + c.id + '"' + (v.category_id === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
      })).join('');

      var body =
        '<div class="grid2">' +
        fieldHtml('标题 *', 'f-title', v.title) +
        fieldHtml('副标题', 'f-sub', v.sub_title) +
        '</div>' +
        '<div class="grid3">' +
        '<div class="field"><span>分类</span><select id="f-vcat">' + catOpts + '</select></div>' +
        fieldHtml('年份', 'f-year', v.year) +
        fieldHtml('评分', 'f-rating', v.rating) +
        '</div>' +
        '<div class="grid3">' +
        fieldHtml('地区', 'f-area', v.area) +
        fieldHtml('语言', 'f-lang', v.lang) +
        fieldHtml('备注（如 更新至20集）', 'f-remarks', v.remarks) +
        '</div>' +
        '<div class="grid2">' +
        fieldHtml('海报地址', 'f-poster', v.poster, { placeholder: 'http:// 或 /uploads/...' }) +
        fieldHtml('横版图地址', 'f-backdrop', v.backdrop) +
        '</div>' +
        '<div class="grid3">' +
        fieldHtml('主演', 'f-actors', v.actors) +
        fieldHtml('导演', 'f-director', v.director) +
        fieldHtml('标签（逗号分隔）', 'f-tags', v.tags) +
        '</div>' +
        '<div class="grid3">' +
        fieldHtml('时长（分钟）', 'f-duration', v.duration) +
        '<div class="field"><span>状态</span><select id="f-status-v">' +
        ['published', 'draft', 'hidden'].map(function (s) {
          var label = { published: '已发布', draft: '草稿', hidden: '隐藏' }[s];
          return '<option value="' + s + '"' + ((v.status || 'published') === s ? ' selected' : '') + '>' + label + '</option>';
        }).join('') + '</select></div>' +
        '<div class="field"><span>首页展示</span><div class="row" style="gap:14px;padding-top:6px">' +
        '<label><input type="checkbox" id="f-rec" ' + (v.is_recommend ? 'checked' : '') + ' style="width:auto" /> 推荐</label>' +
        '<label><input type="checkbox" id="f-slider" ' + (v.is_slider ? 'checked' : '') + ' style="width:auto" /> 轮播</label>' +
        '</div></div>' +
        '</div>' +
        fieldHtml('简介', 'f-desc', v.description, { textarea: true, rows: 4 }) +
        '<div class="field"><span>播放线路（每行一条：集名$地址）</span>' +
        '<div id="lines">' + lines.map(lineCardHtml).join('') + '</div>' +
        '<button class="btn sm" id="add-line">+ 添加线路</button></div>';

      openModal(id ? '编辑影片' : '新增影片', body, function () {
        var payload = {
          title: val('#f-title'),
          sub_title: val('#f-sub'),
          category_id: $('#f-vcat').value || null,
          year: val('#f-year'),
          rating: val('#f-rating'),
          area: val('#f-area'),
          lang: val('#f-lang'),
          remarks: val('#f-remarks'),
          poster: val('#f-poster'),
          backdrop: val('#f-backdrop'),
          actors: val('#f-actors'),
          director: val('#f-director'),
          tags: val('#f-tags'),
          duration: val('#f-duration'),
          status: $('#f-status-v').value,
          is_recommend: $('#f-rec').checked,
          is_slider: $('#f-slider').checked,
          description: val('#f-desc'),
          playLines: readLines(),
        };
        if (!payload.title) throw new Error('标题不能为空');
        var req = id
          ? api('/api/admin/videos/' + id, { method: 'PUT', body: payload })
          : api('/api/admin/videos', { method: 'POST', body: payload });
        return req.then(function () { toast('已保存'); closeModal(); route(); });
      });

      $('#add-line').onclick = function () {
        $('#lines').insertAdjacentHTML('beforeend', lineCardHtml({ name: '', flag: 'm3u8', episodes: [] }));
        bindLineRemove();
      };
      bindLineRemove();
    });
  }

  function lineCardHtml(line) {
    var text = (line.episodes || []).map(function (e) { return (e.name || '') + '$' + e.url; }).join('\n');
    return '<div class="line-card">' +
      '<div class="line-head">' +
      '<input class="line-name" placeholder="线路名，如 线路一" value="' + esc(line.name || '') + '" />' +
      '<input class="line-flag" style="max-width:110px" placeholder="标识" value="' + esc(line.flag || 'm3u8') + '" />' +
      '<button class="btn sm danger line-del">删除</button>' +
      '</div>' +
      '<textarea class="line-eps" rows="4" placeholder="第01集$https://.../1.m3u8&#10;第02集$https://.../2.m3u8">' + esc(text) + '</textarea>' +
      '</div>';
  }

  function bindLineRemove() {
    $$('.line-del').forEach(function (b) {
      b.onclick = function () { b.closest('.line-card').remove(); };
    });
  }

  function readLines() {
    return $$('.line-card').map(function (card) {
      var eps = card.querySelector('.line-eps').value.split('\n').map(function (raw) {
        return raw.trim();
      }).filter(Boolean).map(function (row, i) {
        var idx = row.indexOf('$');
        if (idx < 0) return { name: '第' + (i + 1) + '集', url: row };
        return { name: row.slice(0, idx).trim() || ('第' + (i + 1) + '集'), url: row.slice(idx + 1).trim() };
      }).filter(function (e) { return e.url; });
      return {
        name: card.querySelector('.line-name').value.trim(),
        flag: card.querySelector('.line-flag').value.trim(),
        episodes: eps,
      };
    }).filter(function (l) { return l.episodes.length > 0; });
  }

  // ── 分类 ─────────────────────────────────────────────
  function viewCategories() {
    // 分类 + 采集源一起加载：「指定采集源」多选要列出全部源（含未启用），
    // 与网络版「所有采集源都能调取到分类、匹配人为改」同一口径。
    return Promise.all([getCategories(true), api('/api/admin/sources')]).then(function (r) {
      var cats = r[0];
      var srcList = (r[1] && r[1].items) || [];
      var byId = {};
      cats.forEach(function (c) { byId[c.id] = c; });
      /** 采集状态：自身停用 = 红；上级停用 = 黄（跟着停）；否则绿 */
      function collectCell(c) {
        if (c.collect_off) return '<span class="pill err">已停用</span>';
        var p = c.parent_id ? byId[c.parent_id] : null;
        if (p && p.collect_off) return '<span class="pill warn">随上级停用</span>';
        return '<span class="pill ok">采集中</span>';
      }
      /** 展示状态：自身禁用 = 红（前台完全看不到）；上级禁用 = 黄；否则正常 */
      function showCell(c) {
        if (c.disabled) return '<span class="pill err" title="前台分类入口、列表、首页、搜索都不出现">已禁用</span>';
        var p = c.parent_id ? byId[c.parent_id] : null;
        if (p && p.disabled) return '<span class="pill warn">随上级禁用</span>';
        return '<span class="pill ok">前台可见</span>';
      }
      // 树形展开：按 parent_id 把子分类挂到所属主分类下，缩进显示；
      // sort 只在同一父级（同级）之间比较，新增子分类选好「上级分类」就自动归位，
      // 不用再调全局排序。父分类被删的孤儿子分类兜底为顶层，绝不因脏数据丢行。
      var childrenMap = {};   // parentId -> [子分类]
      var topLevel = [];      // 无上级 / 上级不存在的分类
      cats.forEach(function (c) {
        var pid = c.parent_id;
        if (pid && byId[pid] && Number(pid) !== Number(c.id)) {
          if (!childrenMap[pid]) childrenMap[pid] = [];
          childrenMap[pid].push(c);
        } else {
          topLevel.push(c);
        }
      });
      function cmpSort(a, b) {
        return (Number(a.sort) || 0) - (Number(b.sort) || 0) || (Number(a.id) - Number(b.id));
      }
      Object.keys(childrenMap).forEach(function (k) { childrenMap[k].sort(cmpSort); });
      topLevel.sort(cmpSort);

      // 展开 / 收缩状态：按分类 id 记在 localStorage，刷新、切页回来都保持。
      // 只记录「被收起的节点」，默认全展开，老用户无感。
      var COLLAPSE_KEY = 'dclaw_cat_collapsed';
      var collapsed = {};
      (function loadCollapsed() {
        try {
          var raw = window.localStorage.getItem(COLLAPSE_KEY);
          var arr = raw ? JSON.parse(raw) : [];
          if (Array.isArray(arr)) arr.forEach(function (v) { collapsed[String(v)] = 1; });
        } catch (e) { collapsed = {}; }
      })();
      function saveCollapsed() {
        // 顺手清掉已删除分类的残留 id，避免越积越多。
        Object.keys(collapsed).forEach(function (k) { if (!byId[k]) delete collapsed[k]; });
        try { window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(Object.keys(collapsed))); } catch (e) {}
      }

      function rowHtml(c, depth, ancestors) {
        var off = !!c.collect_off;
        var gone = !!c.disabled;
        var pins = (function () {
          try { var a = JSON.parse(c.source_ids || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
        })();
        var pinCell = pins.length
          ? '<span class="pill ok" title="只从这几个采集源取数">' + pins.length + ' 个指定</span>'
          : '<span class="pill" title="跟随固定主源">默认主源</span>';
        var hasKids = !!(childrenMap[c.id] && childrenMap[c.id].length);
        var folded = !!collapsed[String(c.id)];
        // 有子分类的行前面放折叠三角；没有的补同宽占位，保证同层名称左边缘对齐。
        // 三角方向交给 CSS（border 画的实心三角，data-open=1 朝下=展开、0 朝右=收起），
        // 不用字符 ▾/▸ —— 那些在不同字体下会大小不一、还容易被渲染成 emoji。
        var caret = hasKids
          ? '<button type="button" class="tree-caret" data-cnode="' + c.id + '" data-open="' + (folded ? '0' : '1') +
            '" title="' + (folded ? '展开子分类' : '收起子分类') + '"></button>'
          : '<span class="tree-caret-gap"></span>';
        // 子分类缩进 + 层级连接符号；主分类保持加粗，一眼区分层级。
        var body = depth > 0
          ? '<span class="tree-child"><span class="muted">↳ </span>' + esc(c.name) + '</span>'
          : '<b>' + esc(c.name) + '</b>';
        // 收起时给个「藏了几项」的提示，避免误以为子分类没了。
        var kidsTip = hasKids
          ? '<span class="muted tree-kidtip" data-kidtip="' + c.id + '" style="display:' + (folded ? 'inline' : 'none') +
            '">已收起 ' + childrenMap[c.id].length + ' 项</span>'
          : '';
        var nameHtml = caret + '<span style="padding-left:' + (depth * 25) + 'px">' + body + '</span>' + kidsTip;
        // data-anc = 祖先 id 链：折叠任一祖先时整支一起隐藏，多级嵌套自然生效。
        return '<tr data-anc="' + ancestors.join(',') + '"' +
          '><td>' + nameHtml + '</td><td class="muted">' + esc(c.slug) + '</td>' +
          '<td>' + esc(c.parent_id ? (byId[c.parent_id] ? byId[c.parent_id].name : '#' + c.parent_id) : '—') + '</td>' +
          '<td>' + c.sort + '</td><td>' + c.videoCount + '</td><td>' + pinCell + '</td>' +
          '<td>' + collectCell(c) + '</td>' +
          '<td>' + showCell(c) + '</td>' +
          '<td><div class="actions">' +
          '<button class="btn sm ' + (off ? 'primary' : '') + '" data-ctoggle="' + c.id + '">' +
          (off ? '启用采集' : '停用采集') + '</button>' +
          (c.parent_id
            ? ''
            : '<button class="btn sm ' + (gone ? 'primary' : 'danger') + '" data-cdisable="' + c.id + '">' +
              (gone ? '启用分类' : '禁用分类') + '</button>') +
          '<button class="btn sm" data-cedit="' + c.id + '">编辑</button>' +
          '<button class="btn sm danger" data-cdel="' + c.id + '">删除</button></div></td></tr>';
      }

      var rows = '';
      var emitted = {};
      function walk(nodes, depth, ancestors) {
        nodes.forEach(function (c) {
          if (emitted[c.id]) return;      // 防父子成环的脏数据死循环
          emitted[c.id] = 1;
          rows += rowHtml(c, depth, ancestors);
          var kids = childrenMap[c.id];
          if (kids && kids.length) walk(kids, depth + 1, ancestors.concat([c.id]));
        });
      }
      walk(topLevel, 0, []);
      // 兜底：万一有分类落在环里没被顶层触达，逐个补到顶层，保证一行不丢。
      cats.forEach(function (c) { if (!emitted[c.id]) walk([c], 0, []); });
      if (!rows) rows = '<tr><td colspan="9" class="empty">还没有分类</td></tr>';

      $('#view').innerHTML =
        '<div class="panel"><div class="row between"><h2 style="margin:0">分类管理</h2>' +
        '<div class="actions" style="justify-content:flex-end">' +
        '<button class="btn sm" id="c-expand-all">全部展开</button>' +
        '<button class="btn sm" id="c-collapse-all">全部收起</button>' +
        '<button class="btn primary" id="c-add">+ 新增分类</button></div></div></div>' +
        '<p class="muted" style="margin:8px 0 12px">分类按<b>树形结构</b>排列：子分类缩进挂在所属主分类下，点名称前的<b>方块箭头</b>可收起或展开该分支（状态会记住，刷新后保持）。' +
        '<b>排序号只在同级（同一上级）之间比较</b>，新增子分类只要在「编辑 → 上级分类」选好归属就自动到位，不用再改全局排序。<br>' +
        '所有分类都是<b>同一套规则</b>，没有内置 / 自定义之分：浏览时按「该分类指定的采集源 + 分类映射里配到本栏目的源站栏目」实时取数。<br>' +
        '点「编辑」可给任意分类<b>指定采集源</b>：留空＝跟随固定主源；勾选后只从这几个源取数，没配映射或源没启用就是空的。<br>' +
        '「禁用分类」（只对主分类开放）是<b>整块关掉</b>：前台分类入口、影片列表、首页分区、搜索立刻看不到它和它的子分类，库里已有影片和播放地址保留，点「启用分类」马上恢复。</p></div>' +
        '<div class="panel"><table><thead><tr><th>名称（树形）</th><th>标识</th><th>上级</th><th title="只在同级之间比较">排序</th><th>影片数</th><th>采集源</th><th>采集</th><th>展示</th><th style="width:320px">操作</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>';

      $('#c-add').onclick = function () { openCategoryEditor(null, cats, srcList); };

      // ── 展开 / 收缩 ──
      // 行的 data-anc 是祖先 id 链；任一祖先被收起，整支一起隐藏（多级嵌套天然生效），
      // 所以收一级不用递归遍历子节点，也不会漏掉深层子孙。
      function applyCollapse() {
        $$('[data-anc]').forEach(function (tr) {
          var chain = (tr.dataset.anc || '').split(',');
          var hide = false;
          for (var i = 0; i < chain.length; i++) {
            if (chain[i] && collapsed[chain[i]]) { hide = true; break; }
          }
          tr.style.display = hide ? 'none' : '';
        });
        $$('[data-cnode]').forEach(function (b) {
          var folded = !!collapsed[b.dataset.cnode];
          b.dataset.open = folded ? '0' : '1';
          b.title = folded ? '展开子分类' : '收起子分类';
        });
        $$('[data-kidtip]').forEach(function (s) {
          s.style.display = collapsed[s.dataset.kidtip] ? 'inline' : 'none';
        });
      }
      applyCollapse();
      $$('[data-cnode]').forEach(function (b) {
        b.onclick = function (e) {
          if (e) { e.preventDefault(); e.stopPropagation(); }
          var id = String(b.dataset.cnode);
          if (collapsed[id]) delete collapsed[id]; else collapsed[id] = 1;
          saveCollapsed();
          applyCollapse();
        };
      });
      $('#c-collapse-all').onclick = function () {
        cats.forEach(function (c) {
          if (childrenMap[c.id] && childrenMap[c.id].length) collapsed[String(c.id)] = 1;
        });
        saveCollapsed();
        applyCollapse();
      };
      $('#c-expand-all').onclick = function () {
        collapsed = {};
        saveCollapsed();
        applyCollapse();
      };
      $$('[data-ctoggle]').forEach(function (b) {
        b.onclick = function () {
          var id = Number(b.dataset.ctoggle);
          var c = byId[id];
          if (!c) return;
          var to = c.collect_off ? 0 : 1;
          if (to && !confirm('停用「' + c.name + '」的采集？\n\n之后该分类' + (c.parent_id ? '' : '及其子分类') + '的新片不会被采进来，已入库的影片保持不动。')) return;
          b.disabled = true;
          api('/api/admin/categories/' + id, { method: 'PUT', body: { collectOff: to } })
            .then(function () {
              toast(to ? '已停用采集：' + c.name : '已启用采集：' + c.name);
              state.categories = [];
              route();
            })
            .catch(function (err) { b.disabled = false; toast(err.message, true); });
        };
      });
      $$('[data-cdisable]').forEach(function (b) {
        b.onclick = function () {
          var id = Number(b.dataset.cdisable);
          var c = byId[id];
          if (!c) return;
          var to = c.disabled ? 0 : 1;
          if (to && !confirm('禁用主分类「' + c.name + '」？\n\n1. 前台立刻看不到这个分类及其子分类：分类入口、影片列表、首页分区、搜索都不再出现；\n2. 同时停止该分类的采集，新片不会被采进来。\n\n库里的影片、播放地址都保留，随时能启用回来。')) return;
          b.disabled = true;
          api('/api/admin/categories/' + id, { method: 'PUT', body: { disabled: to } })
            .then(function () {
              toast(to ? '已禁用分类：' + c.name + '（前台已隐藏）' : '已启用分类：' + c.name);
              state.categories = [];
              route();
            })
            .catch(function (err) { b.disabled = false; toast(err.message, true); });
        };
      });
      $$('[data-cedit]').forEach(function (b) {
        b.onclick = function () {
          var id = Number(b.dataset.cedit);
          var catObj = cats.filter(function (x) { return x.id === id; })[0] || null;
          openCategoryEditor(catObj, cats, srcList);
        };
      });
      $$('[data-cdel]').forEach(function (b) {
        b.onclick = function () {
          if (!confirm('确定删除这个分类？')) return;
          api('/api/admin/categories/' + b.dataset.cdel, { method: 'DELETE' })
            .then(function () { toast('已删除'); state.categories = []; route(); })
            .catch(function (err) { toast(err.message, true); });
        };
      });
    });
  }


  function openCategoryEditor(cat, cats, srcList) {
    var c = cat || {};
    srcList = srcList || [];
    // 「上级分类」只列主分类。本站是「主分类 → 子分类」两级模型（分类树、禁用分类、
    // 取数口径都按两级）。以前把服务端返回的全局平铺数组（ORDER BY sort,id，sort 全 0
    // 时按 id 排）直接加缩进字符输出：「电影」后面会挤着短剧/动漫的子分类，看起来
    // 全挂在电影下，主分类又因 id 分散而插在子分类中间 —— 归属完全读不出来。
    var byId = {};
    cats.forEach(function (x) { byId[x.id] = x; });
    function isTop(x) {
      // 父被删的孤儿子分类按顶层兜底，与分类管理页 childrenMap 口径一致
      return !x.parent_id || !byId[x.parent_id] || Number(x.parent_id) === Number(x.id);
    }
    var tops = cats.filter(isTop);
    tops.sort(function (a, b) {
      return (Number(a.sort) || 0) - (Number(b.sort) || 0) || (Number(a.id) - Number(b.id));
    });
    // 编辑时不能把自己设成父，也不能把父改成自己的后代（否则成环，树永远走不完）
    var banned = {};
    if (c.id) {
      banned[String(c.id)] = 1;
      (function markDescendants(id) {
        cats.forEach(function (x) {
          if (banned[String(x.id)] || Number(x.parent_id) !== Number(id)) return;
          banned[String(x.id)] = 1;
          markDescendants(x.id);
        });
      })(c.id);
    }
    var curPid = c.parent_id ? Number(c.parent_id) : 0;
    // 历史三级脏数据：现有上级若是子分类，额外补一条并标注，避免保存时把归属悄悄改丢
    var legacyOpt = '';
    if (curPid && byId[curPid] && !isTop(byId[curPid])) {
      legacyOpt = '<option value="' + curPid + '" selected>⚠ 当前上级：' + esc(byId[curPid].name) + '（子分类，建议改选主分类）</option>';
    }
    var parentOpts = '<option value=""' + (curPid ? '' : ' selected') + '>顶级分类（新建主分类）</option>' +
      tops.filter(function (x) { return !banned[String(x.id)]; }).map(function (x) {
        return '<option value="' + x.id + '"' + (curPid === Number(x.id) ? ' selected' : '') + '>' + esc(x.name) + '</option>';
      }).join('') + legacyOpt;

    // 「指定采集源」：全站同一套规则，主/子、内置/自定义都能选，全部源都列出（含未启用）。
    // 留空 = 跟随固定主源；勾选 = 只从这些源按分类映射取数，没配映射 / 源没启用就是空的。
    var pinned = (function () {
      try { var a = JSON.parse(c.source_ids || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
    })();
    var pinnedSet = {};
    pinned.forEach(function (n) { pinnedSet[Number(n)] = true; });
    // 是否为主分类（有子分类）：只有主分类改「指定采集源」时才需要同步到子分类
    var hasKids = !!(c.id && cats.some(function (x) { return Number(x.parent_id) === Number(c.id); }));
    var srcChecks = srcList.length ? srcList.map(function (s) {
      return '<label style="display:inline-flex;align-items:center;gap:4px;margin:2px 12px 2px 0">' +
        '<input type="checkbox" class="c-src" value="' + s.id + '"' +
        (pinnedSet[Number(s.id)] ? ' checked' : '') + ' style="width:auto" /> ' +
        esc(s.name) + (s.enabled ? '' : ' <span class="muted">(停用)</span>') + '</label>';
    }).join('') : '<span class="muted">还没有采集源</span>';


    var body =
      '<div class="grid2">' + fieldHtml('名称 *', 'c-name', c.name) + fieldHtml('标识（留空自动生成）', 'c-slug', c.slug) + '</div>' +
      '<div class="grid3">' +
      '<div class="field"><span>上级分类</span><select id="c-parent">' + parentOpts + '</select></div>' +
      fieldHtml('排序（小的在前）', 'c-sort', c.sort == null ? 0 : c.sort) +
      fieldHtml('图标（可留空）', 'c-icon', c.icon) +
      '</div>' +
      '<p class="muted" style="margin:-2px 0 10px">本站是「主分类 → 子分类」两级：<b>选主分类</b>＝把新分类建成它的子分类；<b>选「顶级分类」</b>＝新建一个主分类。子分类不再列为上级候选，避免层级越挂越深、归属错乱；已有的树在左侧「分类管理」里看。</p>' +
      fieldHtml('描述', 'c-desc', c.description) +
      '<label><input type="checkbox" id="c-home" ' + (c.show_on_home === 0 ? '' : 'checked') + ' style="width:auto" /> 在首页显示</label>' +
      '<div class="field" style="margin-top:10px"><span>指定采集源</span>' +
      '<div style="padding:6px 0">' + srcChecks + '</div>' +
      '<p class="muted" style="margin:4px 0 0">全部采集源都能在这里选，主分类 / 子分类同一套规则。<b>一个都不勾</b>＝跟随固定主源；<b>勾了</b>就只从这几个源按「分类映射」里配到本栏目的源站栏目取数，没配映射或是源没启用就是空的，绝不串别的源。想精确抓哪个栏目，去「采集源 → 分类映射」把源站栏目配到本分类。</p>' +
      (hasKids
        ? '<label style="display:block;margin-top:8px"><input type="checkbox" id="c-cascade" checked style="width:auto" /> 同步「指定采集源」到子分类（下面<b>所有</b>子分类将自动使用相同的采集源）</label>'
        : '') +
      '</div>' +
      '<div class="field" style="margin-top:10px"><span>关键词补采</span>' +
      '<input id="c-kw" value="' + esc(c.feed_keywords || '') + '" placeholder="留空＝按分类名自动（如「灾难片」→ 灾难、末日、海啸…）；填 - 关闭" />' +
      '<p class="muted" style="margin:4px 0 0">分类映射的源站栏目翻完后，还会拿这些词去各采集源搜片名，把匹配的<b>电影正片</b>补进本分类（解说、动漫、剧集、综艺、体育会自动挡掉）。' +
      '栏目里的片本来就不够往下滚时，靠它续上。多个词用逗号分隔，核心词建议放第一个。</p>' +
      '</div>';

    openModal(cat ? '编辑分类' : '新增分类', body, function () {
      var picked = Array.prototype.slice.call($$('.c-src')).filter(function (el) { return el.checked; })
        .map(function (el) { return Number(el.value); });
      var payload = {
        name: val('#c-name'),
        slug: val('#c-slug'),
        parentId: $('#c-parent').value || null,
        sort: val('#c-sort'),
        icon: val('#c-icon'),
        description: val('#c-desc'),
        showOnHome: $('#c-home').checked,
        sourceIds: picked,
        cascadeSources: !!(hasKids && $('#c-cascade') && $('#c-cascade').checked),
        feedKeywords: val('#c-kw'),
      };
      if (!payload.name) throw new Error('分类名称不能为空');
      var req = cat
        ? api('/api/admin/categories/' + cat.id, { method: 'PUT', body: payload })
        : api('/api/admin/categories', { method: 'POST', body: payload });
      return req.then(function (r) {
        var msg = '已保存';
        if (r && r.cascaded) msg += '，已同步 ' + r.cascaded + ' 个子分类的采集源';
        toast(msg); closeModal(); state.categories = []; route();
      });
    });
  }

  /** 延迟徽标：绿 <=800ms（快源），黄 <=1500ms，红为更慢或不可用 */
  function latencyPill(ms) {
    if (ms == null || ms < 0) return '<span class="muted">未测</span>';
    var cls = ms > 1500 ? 'err' : ms > 800 ? 'warn' : 'ok';
    var star = ms <= 800 ? '⚡' : '';
    return '<span class="pill ' + cls + '">' + star + ms + 'ms</span>';
  }

  /**
   * 直链徽标（线路口径）。
   * 一条线路 = 源站 vod_play_url 里用 $$$ 分隔的一组，直链指这组里的地址能直接播（.m3u8/.mp4）。
   * 云播线路要再解析一次，本站播放器和电视端都播不了，采集时会整条丢掉。
   */
  function linkPill(s) {
    var dl = s.line_direct, lt = s.line_total;
    // 老数据没有线路口径时，退回集数口径，别显示成「未统计」
    var legacy = lt == null || lt <= 0;
    if (legacy) {
      dl = s.direct_count;
      lt = s.link_total;
    }
    if (lt == null || lt <= 0) {
      if (dl == null || dl < 0) return '<span class="muted">未统计</span>';
      return '<span class="muted">样本无播放地址</span>';
    }
    var drop = lt - dl;
    var unit = legacy ? '集' : '条线路';
    if (dl <= 0) {
      return '<span class="pill err" title="该源只返回云播解析网页地址，采集时已自动整条跳过">仅云播 · 不入库</span>';
    }
    var text = drop > 0 ? dl + '/' + lt + ' 条直链线路' : lt + ' 条直链线路';
    var cls = drop > 0 && dl / lt < 0.5 ? 'warn' : 'ok';
    return '<span class="pill ' + cls + '" title="样本里的 ' + lt + ' ' + unit + '：' + dl + ' ' + unit +
      '是可直接播放的直链' + (drop > 0 ? '；' + drop + ' ' + unit + '是云播解析地址，采集时已自动丢弃' : '，全部是直链') +
      '">' + text + '</span>';
  }


  // ── 采集 ─────────────────────────────────────────────
  function viewSources() {
    return Promise.all([api('/api/admin/sources'), api('/api/admin/collect-logs'), getCategories(), api('/api/admin/sources/primary')]).then(function (r) {
      var items = r[0].items, logs = r[1].items, catList = r[2] || [];
      var prim = (r[3] && r[3].primary) || null;
      var catName = {};
      catList.forEach(function (c) { catName[c.id] = c.name; });

      // 「按分类补库」的分类清单跟着「分类管理」走：手动新增的主分类也要能选。
      // 以前这里写死 7 个 option，用户在分类管理里加的主分类永远补不到。
      // 后端 backfillByRoot 按「主分类名称」查库，所以 value 用名称而不是 id/slug。
      var bfTops = (catList || []).filter(function (c) { return !c.parent_id; });
      var bfOpts = bfTops.map(function (c) {
        return '<option value="' + esc(c.name) + '"' + (c.name === '电影' ? ' selected' : '') + '>' +
          esc(c.name) + (c.disabled ? '（已禁用）' : '') + '</option>';
      }).join('') || '<option>电影</option>';
      var rows = items.length ? items.map(function (s) {
        var st = s.last_status === 'success' ? '<span class="pill ok">成功</span>'
          : s.last_status === 'partial' ? '<span class="pill warn">部分成功</span>'
          : s.last_status === 'failed' ? '<span class="pill err">失败</span>' : '<span class="pill">未运行</span>';
        // 定时自动采集已取消（改为浏览即实时取数），这列只反映源是否参与取数
        var auto = s.enabled === 0
          ? '<span class="pill err">已停用</span>'
          : '<span class="pill ok">已启用</span>';
        // 这个源只采哪几个主分类（全不勾＝全部）
        var roots = [];
        try {
          var cfgS = s.config ? JSON.parse(s.config) : {};
          roots = Array.isArray(cfgS.collectRootIds) ? cfgS.collectRootIds : [];
        } catch (e) { roots = []; }
        var scopeTxt = roots.length
          ? '只采：' + roots.map(function (id) { return catName[id] || ('#' + id); }).join('、')
          : '采集全部主分类';
        var star = s.isPrimary
          ? '<span class="pill ok" title="当前主采集源：播放链路只读这个源">★ 主源</span> '
          : '';
        return '<tr><td>' + star + '<b>' + esc(s.name) + '</b><div class="muted">' + esc(s.api_url) + '</div>' +
          '<div class="muted" style="margin-top:2px">🎯 ' + esc(scopeTxt) + '</div></td>' +
          '<td>' + s.videoCount + '</td><td>' + auto + '</td><td>' + latencyPill(s.latency_ms) + '</td>' +
          '<td>' + linkPill(s) + '</td><td>' + st + '</td>' +
          '<td class="muted">' + esc((s.last_run_at || '—')) + '</td>' +
          '<td><div class="actions">' +
          '<button class="btn sm primary" data-collect="' + s.id + '">采集</button>' +
          '<button class="btn sm" data-backfill="' + s.id + '" title="从游标页往后翻，把源站历史片库捞进来（不影响首页最新排序）">补历史</button>' +
          '<button class="btn sm" data-speed="' + s.id + '">测速</button>' +
          (s.isPrimary ? '' : '<button class="btn sm" data-setprimary="' + s.id + '" title="不测速，直接把该源固定为主源">设为主源</button>') +
          '<button class="btn sm" data-sedit="' + s.id + '">编辑</button>' +
          '<button class="btn sm" data-smap="' + s.id + '">分类映射</button>' +
          '<button class="btn sm" data-remap="' + s.id + '">重新归类</button>' +
          '<button class="btn sm danger" data-sdel="' + s.id + '">删除</button>' +
          '</div></td></tr>';
      }).join('') : '<tr><td colspan="8" class="empty">还没有采集源，先添加一个苹果CMS接口</td></tr>';

      var logRows = logs.length ? logs.map(function (l) {
        return '<tr><td class="muted">' + esc(l.createdAt) + '</td><td>' + esc(l.sourceName || '—') + '</td>' +
          '<td><span class="pill ' + (l.level === 'error' ? 'err' : l.level === 'warn' ? 'warn' : 'ok') + '">' + esc(l.level) + '</span></td>' +
          '<td>' + esc(l.message) + '</td></tr>';
      }).join('') : '<tr><td colspan="4" class="empty">暂无采集记录</td></tr>';

      var primTxt = prim && prim.sourceId
        ? '<b>' + esc(prim.name) + '</b>　延迟 ' + (prim.latencyMs >= 0 ? esc(prim.latencyMs) + 'ms' : '未测速') + '　' +
          (prim.fixed ? '<span class="pill ok">已固定</span>' : '<span class="pill warn">自动挑选</span>') +
          (prim.fixed ? ' <button class="btn sm" id="s-clearp">取消固定</button>' : '')
        : '<span class="muted">暂无可用主源（先添加并启用采集源）</span>';
      var primBar =
        '<div class="panel" style="padding:10px 14px;margin:0 0 12px;border-left:3px solid #59c07a">' +
        '<span class="muted">当前主源：</span>' + primTxt +
        '<div class="muted" style="margin-top:4px;font-size:12px">播放链路只读主源，不测速、不自动换源；换源由用户在播放页手动完成。表里标 ★ 的就是它。</div></div>';

      $('#view').innerHTML =
        primBar +
        '<div class="panel"><div class="row between"><h2 style="margin:0">采集源</h2></div>' +
        '<div class="actions" style="justify-content:flex-end;margin:8px 0 6px"><button class="btn primary" id="s-pick" title="跑一次测速，挑最快且有片的源，固定为长期主源">🎯 测速并固定主源</button>' +
        '<button class="btn" id="s-speed">⚡ 一键测速</button>' +
        '<select id="bf-root" style="padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg)" title="主分类来自「分类管理」，新增的主分类会自动出现在这里">' +
        bfOpts +
        '</select>' +
        '<button class="btn primary" id="bf-cats" title="按源站栏目定向采集选中的主分类（源站父栏目多为空壳，子栏目才有货）。手动新增的主分类需先到「分类映射」把源站栏目配到该分类，否则会提示无对应栏目">🎯 按分类补库</button>' +
        '<button class="btn" id="s-backfill-all" title="所有启用源一起往后翻页，把源站历史片库补进来">📚 一键补库</button>' +
        '<button class="btn" id="s-import">导入</button>' +
        '<button class="btn" id="s-export">导出</button>' +
        '<button class="btn primary" id="s-add">+ 添加采集源</button></div>' +
        '<p class="muted" style="margin:8px 0 12px">支持苹果CMS v10 JSON 接口（<code>api.php/provide/vod</code>）。<b>取数方式是「浏览即采集」</b>：前台打开某个分类时，按该分类「指定的采集源 + 分类映射里的源站栏目」实时回源拉一页并入库，<b>不再有定时自动采集</b>，也不区分内置 / 自定义分类。<br>' +
        '「直链线路」列是对该源首页 20 条样本的<b>线路</b>统计：一条线路＝源站在播放地址里用 <code>$$$</code> 分开的一组（常见是「xxxm3u8」直链线路 + 「xxx」（云播）解析线路）。<b>直链</b>指这条线路里的地址是 <code>.m3u8 / .mp4</code>、能直接丢给播放器；云播线路要再解析一次，本站播放器和电视端都播不了，<b>采集时会自动整条丢掉</b>，所以显示「18/20 条直链线路」是正常现象。<br>' +
        '<b>补历史</b>：源站通常有 5000+ 页、上万条记录，普通「采集」只拉最新几页，各源内容高度重复，所以片子涨得很慢。「补历史」会记住每个源翻到第几页，每轮从那里继续往后翻，把老片库慢慢捞进来；入库时保留源站原始发布时间，不会把老片顶到首页「最新」。定时任务每轮也会自动补 20 页。</p>' +
        '<table><thead><tr><th>名称 / 接口</th><th>影片数</th><th>状态</th><th>延迟</th><th>直链线路</th><th>上次结果</th><th>上次运行</th><th style="width:340px">操作</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>' +
        '<div class="panel"><div class="row between"><h2 style="margin:0">采集日志</h2>' +
        '<div class="actions" style="justify-content:flex-end">' +
        '<span class="muted" style="font-size:12px">最近 ' + logs.length + ' 条</span>' +
        '<button class="btn sm" id="log-refresh">刷新</button>' +
        '<button class="btn sm danger" id="log-clear" title="删除全部采集日志记录，不影响已采影片和采集源配置">删除日志</button>' +
        '</div></div>' +
        '<table><thead><tr><th style="width:160px">时间</th><th style="width:140px">来源</th><th style="width:80px">级别</th><th>内容</th></tr></thead>' +
        '<tbody>' + logRows + '</tbody></table></div>';

      $('#log-refresh').onclick = function () { route(); };
      $('#log-clear').onclick = function () {
        if (!confirm('删除全部采集日志？\n\n只删日志记录，不影响已采集的影片、播放地址和采集源配置。')) return;
        var btn = this;
        btn.disabled = true;
        btn.textContent = '删除中…';
        api('/api/admin/collect-logs', { method: 'DELETE' })
          .then(function (r) {
            toast(r.deleted ? '已删除 ' + r.deleted + ' 条采集日志' : '采集日志已经是空的');
            route();
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = '删除日志';
            toast(err.message, true);
          });
      };

      $('#bf-cats').onclick = function () {
        var root = $('#bf-root').value;
        var pages = prompt('「' + root + '」每个源站栏目补多少页？（每页 20 部；源站动作片/喜剧片这类栏目动辄几百页）', '20');
        if (pages === null) return;
        var btn = this;
        btn.disabled = true;
        btn.textContent = '补库中…';
        toast('正在按「' + root + '」逐栏目补库，全部源走完可能要几分钟');
        api('/api/admin/sources/backfill-cats-all', { method: 'POST', body: { root: root, pages: Number(pages) || 20 } })
          .then(function (r) {
            var bad = r.results.filter(function (x) { return !x.ok; });
            var skip = r.results.filter(function (x) { return x.ok && !x.targets; });
            var noTarget = r.sources > 0 && skip.length === r.sources;
            toast('「' + r.root + '」补库完成：' + r.sources + ' 个源，拉取 ' + r.fetched + '，新增 ' + r.created +
              (skip.length ? '，' + skip.length + ' 个源无对应栏目' : '') +
              (bad.length ? '，失败 ' + bad.length + ' 个' : '') +
              (noTarget ? '。新增的主分类请先在「分类映射」里把源站栏目配到该分类' : ''));
            route();
          })
          .catch(function (err) { toast(err.message, true); btn.disabled = false; btn.textContent = '🎯 按分类补库'; });
      };

      $('#s-backfill-all').onclick = function () {
        var pages = prompt('每个源补多少页历史？（每页约 20 部，最多 60 页；源会逐个串行处理）', '40');
        if (pages === null) return;
        var btn = this;
        btn.disabled = true;
        btn.textContent = '补库中…';
        toast('开始补库，源多时请耐心等 1-2 分钟');
        api('/api/admin/sources/backfill-all', { method: 'POST', body: { pages: Number(pages) || 40 } })
          .then(function (r) {
            var bad = r.results.filter(function (x) { return !x.ok; });
            toast('补库完成：' + r.sources + ' 个源，拉取 ' + r.fetched + '，新增 ' + r.created +
              (bad.length ? '，失败 ' + bad.length + ' 个' : ''));
            route();
          })
          .catch(function (err) { toast(err.message, true); btn.disabled = false; btn.textContent = '📚 一键补库'; });
      };

      $('#s-speed').onclick = function () {
        var btn = this;
        btn.disabled = true;
        btn.textContent = '测速中…';
        api('/api/admin/maintenance/speedtest', { method: 'POST', body: { apply: false } })
          .then(function (r) {
            btn.disabled = false;
            btn.textContent = '⚡ 一键测速';
            if (r.refused) {
              toast(r.refused, true);
              route();
              return;
            }
            if (!r.slow.length) {
              toast('很好：' + r.kept.length + ' 个源都在 ' + r.thresholdMs + 'ms 内');
              route();
              return;
            }
            var names = r.slow.map(function (x) {
              return '· ' + x.name + '（' + (x.ms < 0 ? (x.error || '不可用') : x.ms + 'ms') + '）';
            }).join('\n');
            var msg = '测速完成（阈值 ' + r.thresholdMs + 'ms）\n\n'
              + '保留 ' + r.kept.length + ' 个\n'
              + '过滤 ' + r.slow.length + ' 个：\n' + names
              + '\n\n停用的源不再参与采集与搜索补采集（可随时在编辑里重新启用）。是否停用？';
            if (!confirm(msg)) { route(); return; }
            api('/api/admin/maintenance/speedtest', { method: 'POST', body: { apply: true } })
              .then(function (r2) {
                toast(r2.refused ? r2.refused : '已停用 ' + r2.slow.length + ' 个源，保留 ' + r2.kept.length + ' 个', !!r2.refused);
                route();
              })
              .catch(function (err) { toast(err.message, true); });
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = '⚡ 一键测速';
            toast(err.message, true);
          });
      };
      $('#s-pick').onclick = function () {
        var btn = this;
        if (!confirm('逐个测速所有已启用的采集源，挑出「有片 + 有直链 + 响应最快」的一个固定为主源。\n\n会覆盖当前主源设置，继续？')) return;
        btn.disabled = true;
        btn.textContent = '测速中…';
        api('/api/admin/sources/pick-primary', { method: 'POST', body: {} })
          .then(function (r) {
            var p = (r && r.primary) || {};
            toast('已固定主源：' + (p.name || '—') + (p.latencyMs >= 0 ? '（' + p.latencyMs + 'ms）' : ''));
            route();
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = '🎯 测速并固定主源';
            toast(err.message, true);
          });
      };
      $$('[data-setprimary]').forEach(function (b) {
        b.onclick = function () {
          b.disabled = true;
          api('/api/admin/sources/' + b.dataset.setprimary + '/set-primary', { method: 'POST', body: {} })
            .then(function (p) { toast('已设为主源：' + (p.name || '—')); route(); })
            .catch(function (err) { b.disabled = false; toast(err.message, true); });
        };
      });
      var clearP = $('#s-clearp');
      if (clearP) clearP.onclick = function () {
        clearP.disabled = true;
        api('/api/admin/sources/primary/clear', { method: 'POST', body: {} })
          .then(function () { toast('已取消固定，改回按测速延迟自动挑最快'); route(); })
          .catch(function (err) { clearP.disabled = false; toast(err.message, true); });
      };
      $$('[data-speed]').forEach(function (b) {
        b.onclick = function () {
          var old = b.textContent;
          b.disabled = true;
          b.textContent = '…';
          api('/api/admin/sources/' + b.dataset.speed + '/speedtest', { method: 'POST', body: {} })
            .then(function (r) {
              var msg = r.name + '：' + (r.ok ? r.ms + 'ms' + (r.slow ? '（偏慢）' : '') : '不可用 · ' + (r.error || '超时'));
              if (r.ok && r.lines > 0) {
                msg += '｜' + (r.directLines > 0
                  ? r.directLines + '/' + r.lines + ' 条直链线路'
                  : '仅云播线路，采集时不入库');
              }
              toast(msg, !r.ok);
              route();
            })
            .catch(function (err) {
              b.disabled = false;
              b.textContent = old;
              toast(err.message, true);
            });
        };
      });
      $('#s-add').onclick = function () { openSourceEditor(null); };
      $('#s-export').onclick = function () {
        api('/api/admin/sources/export').then(function (d) {
          var payload = {
            version: 1,
            exportedAt: new Date().toISOString(),
            sources: d.items || [],
          };
          var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'dclaw-sources-' + new Date().toISOString().slice(0, 10) + '.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(a.href);
          toast('已导出 ' + payload.sources.length + ' 个采集源');
        }).catch(function (err) { toast(err.message, true); });
      };
      $('#s-import').onclick = function () {
        var inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'application/json,.json';
        inp.onchange = function () {
          var f = inp.files[0];
          if (!f) return;
          var reader = new FileReader();
          reader.onload = function () {
            try {
              var data = JSON.parse(reader.result);
              var arr = Array.isArray(data) ? data : (data.sources || data.items || []);
              if (!Array.isArray(arr) || !arr.length) { toast('文件中没有可导入的采集源', true); return; }
              if (!confirm('即将导入 ' + arr.length + ' 个采集源（同名同接口将自动跳过），继续？')) return;
              api('/api/admin/sources/import', { method: 'POST', body: arr })
                .then(function (res) {
                  toast('导入完成：新增 ' + res.imported + ' 个，跳过重复 ' + res.skipped + ' 个');
                  route();
                })
                .catch(function (err) { toast(err.message, true); });
            } catch (e) { toast('文件解析失败：' + e.message, true); }
          };
          reader.readAsText(f);
        };
        inp.click();
      };
      $$('[data-collect]').forEach(function (b) {
        b.onclick = function () {
          var pages = prompt('采集页数（每页约 20 部，最多 40 页）', '1');
          if (pages === null) return;
          b.disabled = true;
          b.textContent = '采集中…';
          api('/api/admin/sources/' + b.dataset.collect + '/collect', {
            method: 'POST', body: { pages: Number(pages) || 1 },
          })
            .then(function (s) { toast('完成：拉取 ' + s.fetched + '，新增 ' + s.created + '，更新 ' + s.updated + (s.failed ? '，失败 ' + s.failed : '')); route(); })
            .catch(function (err) { toast(err.message, true); b.disabled = false; b.textContent = '采集'; });
        };
      });
      $$('[data-backfill]').forEach(function (b) {
        b.onclick = function () {
          var pages = prompt('补历史页数（从该源游标页往后翻，每页约 20 部，最多 60 页）', '60');
          if (pages === null) return;
          b.disabled = true;
          b.textContent = '补库中…';
          api('/api/admin/sources/' + b.dataset.backfill + '/backfill', {
            method: 'POST', body: { pages: Number(pages) || 60 },
          })
            .then(function (s) {
              toast('补库完成：拉取 ' + s.fetched + '，新增 ' + s.created +
                (s.nextCursor != null ? '，下轮从第 ' + s.nextCursor + ' 页继续' : ''));
              route();
            })
            .catch(function (err) { toast(err.message, true); b.disabled = false; b.textContent = '补历史'; });
        };
      });
      $$('[data-sedit]').forEach(function (b) {
        b.onclick = function () {
          var s = items.filter(function (x) { return String(x.id) === b.dataset.sedit; })[0];
          if (s) openSourceEditor(s);
        };
      });
      $$('[data-smap]').forEach(function (b) {
        b.onclick = function () {
          var s = items.filter(function (x) { return String(x.id) === b.dataset.smap; })[0];
          if (s) openSourceMap(s);
        };
      });
      $$('[data-remap]').forEach(function (b) {
        b.onclick = function () {
          if (!confirm('按当前映射和匹配规则，把该源已采集的影片全部重新归类？')) return;
          b.disabled = true;
          b.textContent = '处理中…';
          api('/api/admin/sources/' + b.dataset.remap + '/recategorize', { method: 'POST' })
            .then(function (d) { toast('重新归类完成：共 ' + d.total + ' 部，已归类 ' + d.changed + ' 部' + (d.uncategorized ? '，无法识别 ' + d.uncategorized + ' 部' : '')); route(); })
            .catch(function (err) { toast(err.message, true); b.disabled = false; b.textContent = '重新归类'; });
        };
      });
      $$('[data-sdel]').forEach(function (b) {
        b.onclick = function () {
          if (!confirm('删除采集源？已采集的影片不会删除。')) return;
          api('/api/admin/sources/' + b.dataset.sdel, { method: 'DELETE' })
            .then(function () { toast('已删除'); route(); })
            .catch(function (err) { toast(err.message, true); });
        };
      });
    });
  }

  function parseSourceConfig(s) {
    try { return s.config ? JSON.parse(s.config) : {}; } catch (e) { return {}; }
  }

  function openSourceEditor(source) {
    var s = source || {};
    var cfg = parseSourceConfig(s);
    getCategories().then(function (cats) {
      var topCats = (cats || []).filter(function (c) { return !c.parent_id; });
      var targetVal = Number(cfg.targetCategoryId) || null;
      var targetOpts = ['<option value="">不指定（按源分类自动分散到全站各大类）</option>'].concat(topCats.map(function (c) {
        return '<option value="' + c.id + '"' + (targetVal === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
      })).join('');
      var curRoots = Array.isArray(cfg.collectRootIds) ? cfg.collectRootIds.map(Number) : [];
      var rootChecks = topCats.map(function (c) {
        return '<label style="display:inline-flex;align-items:center;gap:5px;margin:0 14px 6px 0;white-space:nowrap">' +
          '<input type="checkbox" class="s-root" value="' + c.id + '"' + (curRoots.indexOf(c.id) >= 0 ? ' checked' : '') +
          ' style="width:auto" /> ' + esc(c.name) + '</label>';
      }).join('');
      var body =
        fieldHtml('名称 *', 's-name', s.name || '', { placeholder: '如 某某资源站' }) +
        fieldHtml('接口地址 *', 's-api', s.api_url || '', { placeholder: 'https://xxx.com/api.php/provide/vod' }) +
        '<div class="field"><span>启用</span><div style="padding-top:6px"><label><input type="checkbox" id="s-enabled" ' + (s.id && s.enabled === 0 ? '' : 'checked') + ' style="width:auto" /> 启用此源</label>' +
        '<div style="font-size:12px;color:#888;line-height:1.6;margin-top:4px">本站已改为<b>浏览即采集</b>（打开分类就实时回源拉一页），<b>不再有定时自动采集</b>；这里只控制该源是否参与取数。需要提前囤片时用下面的「采集 / 补历史 / 一键补库 / 按分类补库」，都是手动触发。</div></div></div>' +
        '<div class="field"><span>采集哪些主分类</span><div style="padding:6px 0">' + (rootChecks || '<span class="muted">还没有主分类</span>') + '</div>' +
        '<div style="font-size:12px;color:#888;line-height:1.6">勾上哪个就<b>只采集哪个</b>（电影、电视剧、动漫…可以多选）；<b>一个都不勾＝全部分类都采</b>。不在勾选范围内的影片采集时直接跳过，不会入库，日志里会显示「跳过(未勾选的分类)」。</div></div>' +
        '<div class="field"><span>指定主分类</span><select id="s-target-cat">' + targetOpts + '</select>' +
        '<div style="font-size:12px;color:#888;line-height:1.6;margin-top:4px">选中后：这个源采集到的影片<b>全部归入该分类</b>，不再按源分类名分散到其他大类（同名影片也照常入库、照常在该分类显示）。想恢复全站自动分类就选“不指定”。</div></div>' +
        '<div class="field"><label style="display:block;margin:4px 0"><input type="checkbox" id="s-autosub" style="width:auto" /> 自动创建本站还没有的子分类（挂到「指定主分类」下）</label>' +
        '<div style="font-size:12px;color:#888;line-height:1.6">勾上并在上面选好「指定主分类」后，保存时会读取该源的 ?ac=list 分类，把<b>本站全站还没有</b>的子分类建到该主分类下。判重看的是全站所有分类：只要本站任意位置已有同名子分类（<b>不管挂在哪个主分类下、是不是别的采集源建的</b>），就一律跳过、绝不建第二份，避免出现相同子分类；主分类本身与成人分类不会建。不选指定主分类时本项不生效。</div></div>' +
        '<p class="muted">手动「采集」按最近更新增量拉取；「补历史 / 补库」从游标页往后翻，把源站老片库捞进来（保留源站原始发布时间，不会顶到首页「最新」）。若设置了「指定主分类」，无法归入任何已知分类（名称、规则都匹配不上）的影片将统一归入该主分类，避免成为未分类；可用「分类映射」精细控制，用「重新归类」把已采集影片按新规则重分。</p>';

      openModal(source ? '编辑采集源' : '添加采集源', body, function () {
        var tc = val('#s-target-cat');
        var payload = {
          name: val('#s-name'),
          apiUrl: val('#s-api'),
          type: 'apple_cms',
          enabled: $('#s-enabled').checked,
          config: JSON.stringify({
            targetCategoryId: tc ? Number(tc) : null,
            deepPages: cfg.deepPages == null ? 20 : Number(cfg.deepPages),
            collectRootIds: $$('.s-root').filter(function (x) { return x.checked; }).map(function (x) { return Number(x.value); }),
          }),
        };
        if (!payload.name || !payload.apiUrl) throw new Error('名称和接口地址必填');
        var autoSub = $('#s-autosub').checked;
        var saved = (source
          ? api('/api/admin/sources/' + source.id, { method: 'PUT', body: payload })
              .then(function () { return source.id; })
          : api('/api/admin/sources', { method: 'POST', body: payload })
              .then(function (d) { return d && d.id; })
        );
        return saved.then(function (srcId) {
          var base = '已保存';
          if (!autoSub || !tc || !srcId) { toast(base); closeModal(); route(); return; }
          // 补建是附加动作，失败不阻断「源已保存」
          return autoCreateSubCategories(srcId, Number(tc))
            .then(function (r) {
              var pass = (r.skipped || 0) + (r.dup || 0);
              toast(base + '，自动补建 ' + r.made + ' 个子分类'
                + (pass ? '（全站已有同名，跳过 ' + pass + ' 个）' : ''));
            })
            .catch(function (err) { toast(base + '；子分类补建未完成：' + err.message, true); })
            .then(function () { closeModal(); route(); });
        });
      });
    });
  }

  /**
   * 添加/编辑采集源后：把该源 ?ac=list 分类里、本站还没有的子分类补建到「指定主分类」下。
   *
   * 「已存在」按【全站】判定：只要本站任意位置已有同名子分类 —— 不管挂在哪个主分类下、
   * 是不是别的采集源创建的、是否停用/停采 —— 一律跳过，绝不建第二份，避免出现相同子分类。
   * 大类本身、成人分类、空名也都不建。
   *
   * 前端用归一化名称（NFKC + 去空白 + 小写）过滤并强制刷新分类缓存；
   * 每次 POST 带 uniqueName:true，由服务端再做一次全库同名幂等兜底，
   * 防止并发 / 缓存 / 其它入口漏判。返回 { made, skipped, dup }。
   */
  function autoCreateSubCategories(sourceId, targetCatId) {
    var norm = function (n) {
      return String(n || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    };
    var adult = function (n) {
      if (n.indexOf('🔞') >= 0) return true;
      var u = n.toUpperCase();
      return ['AV-', 'AVZY', '黄AV', '黑料', '无码', '有码', '成人'].some(function (w) {
        return u.indexOf(w.toUpperCase()) >= 0;
      });
    };
    return Promise.all([
      api('/api/admin/sources/' + sourceId + '/categories'),
      getCategories(true),   // 强制刷新，拿到全站最新分类（含其它采集源刚建的）
    ]).then(function (r) {
      var classes = (r[0] && r[0].classes) || [];
      var local = r[1] || [];
      var existing = {}, topNames = {}, seen = {}, names = [], skipped = 0;
      local.forEach(function (c) {
        var k = norm(c.name);
        if (k) existing[k] = 1;                    // 全站任意层级、任意来源都算已存在
        if (!c.parent_id && k) topNames[k] = 1;
      });
      ['电影', '电视剧', '动漫', '综艺', '短剧', '纪录片', '解说', '生活']
        .forEach(function (n) { topNames[norm(n)] = 1; });
      classes.forEach(function (c) {
        var nm = String(c.name || '').trim();
        var k = norm(nm);
        if (!k) return;
        if (topNames[k] || adult(nm) || existing[k]) { skipped += 1; return; }
        if (seen[k]) return;                       // 同一批源分类里重名只建一次
        seen[k] = 1;
        names.push(nm);
      });
      // 串行创建，避免并发写产生同名 slug 竞争；单个失败不影响其余
      var made = 0, dup = 0;
      return names.reduce(function (p, nm) {
        return p.then(function () {
          return api('/api/admin/categories', {
            method: 'POST',
            body: { name: nm, parentId: targetCatId, showOnHome: false, uniqueName: true },
          }).then(function (d) {
            if (d && d.existed) dup += 1; else made += 1;
          }, function () { return null; });
        });
      }, Promise.resolve()).then(function () {
        return { made: made, skipped: skipped, dup: dup };
      });
    });
  }

  /** 分类映射：源站栏目 → 本站分类；本站缺栏目时可就地新建子分类并直接挂映射 */
  function openSourceMap(source) {
    // 判定 Adult：与 autoCreateSubCategories 同一口径，内容合规不建成人分类。
    function adult(n) {
      if (n.indexOf('🔞') >= 0) return true;
      var u = n.toUpperCase();
      return ['AV-', 'AVZY', '黄AV', '黑料', '无码', '有码', '成人'].some(function (w) {
        return u.indexOf(w.toUpperCase()) >= 0;
      });
    }
    var btnToast = function (msg, isErr) { toast(msg, isErr); };
    btnToast('正在拉取源分类…');
    // local 改用完整分类树（含 parent_id），既做下拉候选，又给「新建子分类」提供上级主分类选项。
    Promise.all([
      api('/api/admin/sources/' + source.id + '/categories'),
      getCategories(true),
    ]).then(function (r) {
      var classes = (r[0] && r[0].classes) || [];
      var local = (r[1] || []).slice();          // 可增长：就地新建后 push 进来
      var topCats = local.filter(function (c) { return !c.parent_id; });
      var map = {};
      try { map = source.category_map ? JSON.parse(source.category_map) : {}; } catch (e) { map = {}; }

      function optionsHtml(cur) {
        return ['<option value="">不归类（自动匹配）</option>'].concat(local.map(function (l) {
          return '<option value="' + l.id + '"' + (String(cur) === String(l.id) ? ' selected' : '') + '>' + esc(l.name) + '</option>';
        })).join('');
      }
      var topOpts = topCats.map(function (c) {
        return '<option value="' + c.id + '">' + esc(c.name) + '</option>';
      }).join('');

      var body = classes.length
        ? '<p class="muted" style="margin:0 0 12px">把每个<b>源站栏目</b>指向本站分类。本站还没有对应子分类时，点该行右侧的 <b>＋ 新建子分类</b>，' +
          '输入名称、选好上级主分类即可就地创建并自动挂上映射；新分类会<b>自动指定本采集源</b>，保存后立刻能按源站真实栏目取数，不用再去「分类」页来回切换。</p>' +
          classes.map(function (c) {
            var sid = String(c.id);
            var cur = map[c.id] != null ? map[c.id] : (map[c.name] != null ? map[c.name] : '');
            return '<div class="field map-row" data-srcid="' + esc(sid) + '">' +
              '<span>' + esc(c.name) + '（源ID ' + esc(c.id) + '）</span>' +
              '<div class="map-line">' +
                '<select data-map-id="' + esc(sid) + '">' + optionsHtml(cur) + '</select>' +
                '<button type="button" class="btn sm map-new-btn" data-new-for="' + esc(sid) + '">＋ 新建子分类</button>' +
              '</div>' +
              '<div class="map-new-form hidden" data-form-for="' + esc(sid) + '">' +
                '<div class="map-new-grid">' +
                  '<input type="text" class="map-new-name" placeholder="子分类名称" value="' + esc(c.name) + '" />' +
                  '<select class="map-new-parent">' + topOpts + '</select>' +
                  '<button type="button" class="btn sm primary map-new-ok" data-ok-for="' + esc(sid) + '">创建并选用</button>' +
                  '<button type="button" class="btn sm map-new-cancel" data-cancel-for="' + esc(sid) + '">取消</button>' +
                '</div>' +
                '<p class="muted" style="margin:4px 0 0">将创建为所选主分类下的子分类，并指定采集源「' + esc(source.name) + '」。全站已有同名分类则直接复用，不会重复创建。</p>' +
              '</div>' +
            '</div>';
          }).join('')
        : '<p class="empty">源接口没有返回分类列表</p>';

      openModal('分类映射 · ' + source.name, body, function () {
        // 只改动「这次渲染出来的行」，没渲染的栏目原样保留。
        // 旧写法从空对象重建整张表：源站某次没返回某个栏目（接口抖动 / 栏目改名 /
        // 整次拉取失败）时，那次保存就把该栏目的映射静默删掉了 —— 用户会觉得
        // 「我明明每个源都配过」，其实是保存时被抹掉。
        var newMap = {};
        Object.keys(map || {}).forEach(function (k) { newMap[k] = map[k]; });
        $$('[data-map-id]').forEach(function (sel) {
          var k = sel.dataset.mapId;
          if (sel.value) newMap[k] = Number(sel.value);
          else delete newMap[k];
        });
        return api('/api/admin/sources/' + source.id, { method: 'PUT', body: { categoryMap: newMap } })
          .then(function () { toast('映射已保存，点「重新归类」可应用到已采集影片'); closeModal(); route(); });
      });

      // ── 就地新建子分类：展开 / 收起 ─────────────────────
      function closeAllForms() {
        $$('.map-new-form').forEach(function (f) { f.classList.add('hidden'); });
      }
      $$('.map-new-btn').forEach(function (b) {
        b.onclick = function () {
          var sid = b.dataset.newFor;
          var form = $('.map-new-form[data-form-for="' + sid + '"]');
          if (!form) return;
          var wasHidden = form.classList.contains('hidden');
          closeAllForms();
          if (wasHidden) {
            form.classList.remove('hidden');
            var inp = $('.map-new-name', form);
            if (inp) { inp.focus(); inp.select(); }
          }
        };
      });
      $$('.map-new-cancel').forEach(function (b) {
        b.onclick = function () { closeAllForms(); };
      });
      $$('.map-new-ok').forEach(function (b) {
        b.onclick = function () {
          var sid = b.dataset.okFor;
          var form = $('.map-new-form[data-form-for="' + sid + '"]');
          if (!form) return;
          var name = ($('.map-new-name', form).value || '').trim();
          var parentId = $('.map-new-parent', form).value || '';
          if (!name) { toast('子分类名称不能为空', true); return; }
          if (adult(name)) { toast('含成人词的分类不允许创建', true); return; }
          if (!parentId) { toast('请先选择上级主分类', true); return; }
          b.disabled = true;
          var oldText = b.textContent;
          b.textContent = '创建中…';
          // uniqueName：全站归一判重，命中直接复用现有分类 id，绝不建第二份；
          // sourceIds：让新分类立即指定本采集源，映射保存后 /api/feed 就能按真实 type_id 取数。
          api('/api/admin/categories', {
            method: 'POST',
            body: {
              name: name,
              parentId: Number(parentId),
              showOnHome: false,
              uniqueName: true,
              sourceIds: [source.id],
            },
          }).then(function (d) {
            var id = Number(d && d.id);
            if (!id) throw new Error('创建失败：服务端未返回分类 id');
            var reused = !!(d && d.existed);
            var display = name;
            if (!local.some(function (l) { return Number(l.id) === id; })) {
              local.push({ id: id, name: name, parent_id: Number(parentId) });
            } else {
              var hitRow = local.filter(function (l) { return Number(l.id) === id; })[0];
              if (hitRow) display = hitRow.name;
            }
            // 所有下拉补齐新选项（含刚建这一行之外，其它源站栏目也能选用它），当前行选中。
            $$('[data-map-id]').forEach(function (sel) {
              if (!Array.prototype.slice.call(sel.options).some(function (o) { return Number(o.value) === id; })) {
                var opt = document.createElement('option');
                opt.value = String(id);
                opt.textContent = display;
                sel.appendChild(opt);
              }
              if (sel.dataset.mapId === sid) sel.value = String(id);
            });
            closeAllForms();
            toast((reused ? '已存在同名分类，直接复用：' : '已新建子分类：') + display);
          }).catch(function (err) {
            toast('新建子分类失败：' + err.message, true);
          }).then(function () {
            b.disabled = false;
            b.textContent = oldText;
          });
        };
      });
    }).catch(function (err) { toast(err.message, true); });
  }

  // ── 维护（采集数据体检 / 清理）─────────────────────────
  function sizeHuman(n) {
    n = Number(n) || 0;
    if (n <= 0) return '0 B';
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
    return (v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + u[i];
  }

  function viewMaintenance() {
    return api('/api/admin/maintenance/stats').then(function (s) {
      var h = s.human;
      var cards = [
        ['数据库', h.db], ['WAL 日志', h.wal], ['可压缩回收', h.reclaimable],
        ['采集原始 JSON', h.extra], ['转码临时文件', h.tmp], ['磁盘剩余', h.diskFree],
      ];
      var rows = (s.bySize || []).slice(0, 12).map(function (r) {
        var isIdx = /^(idx_|sqlite_)/.test(r.name);
        var n = s.counts[r.name];
        return '<tr><td>' + esc(r.name) + (isIdx ? ' <span class="pill">索引</span>' : '') + '</td>' +
          '<td>' + (n == null ? '—' : n) + '</td>' +
          '<td class="muted">' + sizeHuman(r.bytes) + '</td></tr>';
      }).join('');
      var tips = (s.tips || []).length
        ? '<div class="tips">' + s.tips.map(function (t) { return '<div>· ' + esc(t) + '</div>'; }).join('') + '</div>'
        : '';
      var staleOpts = [7, 15, 30, 60, 90].map(function (d) {
        return '<option value="' + d + '"' + (d === 30 ? ' selected' : '') + '>' + d + ' 天（' + (s.stale[d] || 0) + ' 部）</option>';
      }).join('');

      $('#view').innerHTML =
        '<div class="cards">' + cards.map(function (c) {
          return '<div class="card"><div class="k">' + c[0] + '</div><div class="v">' + esc(c[1]) + '</div></div>';
        }).join('') + '</div>' +

        '<div class="panel"><h2>采集数据会不会一直变大？</h2>' +
        '<p class="muted">同一个源重复采集同一部片是<b>更新</b>而不是新增，所以影片数不会随时间无限膨胀；' +
        '真正会缓慢增长的是：采集日志（每次一条）、已下架但本地还留着的影片、以及删除记录后留下的空闲页。' +
        '下面按需清理即可，清理不影响正常播放。</p>' + tips + '</div>' +

        '<div class="panel"><h2>表 / 索引占用</h2>' +
        '<table><thead><tr><th>名称</th><th>行数</th><th>占用</th></tr></thead><tbody>' +
        (rows || '<tr><td colspan="3" class="empty">暂无数据</td></tr>') + '</tbody></table>' +
        '<p class="muted" style="margin:8px 0 0">videos.extra 存的是采集接口返回的原始 JSON，通常占数据库一半以上；' +
        '清空它不影响播放，但之后无法用「重新归类」给这些片重新分分类。</p></div>' +

        '<div class="panel"><h2>地区筛选索引</h2>' +
        '<p class="muted">分类页「地区」筛选栏的候选来自 video_areas 索引。' +
        '影片库重新采集 / 从备份恢复后索引可能是空的，地区那一栏就不会出现；' +
        '点下面按钮按现有影片的 area 字段全量重建一次。之后新采集的影片会自动写索引。</p>' +
        '<div class="row" style="margin-top:10px">' +
        '<button class="btn" id="m-areas">重建地区索引</button>' +
        '<span id="m-areas-out" class="muted"></span></div></div>' +

        '<div class="panel"><h2>同片归并</h2>' +
        '<p class="muted">同一部片被多个采集源收录时，库里各留一条记录（播放时可换源），' +
        '列表按「归一标题」只显示一张卡。改了片名、换了归并规则或新增采集源后，' +
        '点下面按钮全量重算一次；之后新采集的影片会自动归到已有的同片组里。</p>' +
        '<div class="row" style="margin-top:10px">' +
        '<button class="btn" id="m-merge">重建同片归并</button>' +
        '<span id="m-merge-out" class="muted"></span></div></div>' +

        '<div class="panel"><h2>海报修复</h2>' +
        '<p class="muted">源站有些图床已不可达（如 pic.youkupic.com），数据库里虽然有地址，' +
        '前台只会显示「暂无海报」。这里按片名去其它采集源找同一部片的封面，' +
        '确认图片能打开才写回；同片多源的坏图一起换，不影响线路和换源。<br />' +
        '<b>已开启自动补采</b>：浏览到缺图的片会自动回其它采集源补真海报地址，' +
        '确认图片能打开才写库，不用手动点下面的按钮。</p>' +
        '<p class="muted" id="m-poster-auto">自动补采状态：读取中…</p>' +
        '<div class="row" style="margin-top:10px">' +
        '<button class="btn" id="m-poster-movie">修复电影海报</button>' +
        '<button class="btn" id="m-poster-all">修复全库海报</button>' +
        '<span id="m-poster-out" class="muted"></span></div></div>' +

        '<div class="panel"><h2>清理</h2>' +
        '<label class="mi"><input type="checkbox" id="m-logs" checked /> 裁剪采集日志，保留最近 ' +
        '<input id="m-keep" type="number" min="0" max="100000" value="' + (s.logs.keep || 3000) + '" class="num" /> 条' +
        '<span class="muted">（当前 ' + s.logs.rows + ' 条' + (s.logs.oldest ? '，最早 ' + esc(String(s.logs.oldest).slice(0, 10)) : '') + '）</span></label>' +

        '<label class="mi"><input type="checkbox" id="m-extra" /> 清空采集原始 JSON 快照' +
        '<span class="muted">（' + h.extra + ' / ' + s.extra.rows + ' 部）</span></label>' +

        '<label class="mi"><input type="checkbox" id="m-stale" /> 删除 ' +
        '<select id="m-days" class="num">' + staleOpts + '</select> 未更新的采集影片' +
        '<span class="muted">（只删采集来的；手动添加的、最近采过的都不动）</span></label>' +

        '<label class="mi"><input type="checkbox" id="m-orphans" checked /> 清理孤儿线路 / 集数' +
        '<span class="muted">（' + (s.orphans.playLines + s.orphans.episodes) + ' 行）</span></label>' +

        '<label class="mi"><input type="checkbox" id="m-tmp" checked /> 清理闲置转码分片' +
        '<span class="muted">（' + sizeHuman(s.tmp.idleBytes) + '，正在播放的不动）</span></label>' +

        '<label class="mi"><input type="checkbox" id="m-vacuum" checked /> 压缩数据库（VACUUM）' +
        '<span class="muted">（回收 ' + h.reclaimable + ' 空闲页，采集进行中会跳过）</span></label>' +

        '<div class="row" style="margin-top:14px">' +
        '<button class="btn" id="m-preview">先预览</button>' +
        '<button class="btn danger" id="m-run">执行清理</button>' +
        '<button class="btn ghost" id="m-refresh">刷新</button>' +
        '</div><div id="m-out" class="muted" style="margin-top:12px"></div></div>';

      function collectOpts() {
        var o = { dryRun: true, orphans: $('#m-orphans').checked, tmp: $('#m-tmp').checked, vacuum: $('#m-vacuum').checked };
        if ($('#m-logs').checked) {
          var keep = parseInt($('#m-keep').value, 10);
          o.logs = isFinite(keep) && keep >= 0 ? keep : 3000;
        }
        if ($('#m-extra').checked) o.extra = true;
        if ($('#m-stale').checked) o.staleDays = parseInt($('#m-days').value, 10) || 30;
        return o;
      }

      $('#m-refresh').onclick = function () { route(); };

      api('/api/admin/maintenance/poster-auto-stats').then(function (d) {
        var el = $('#m-poster-auto');
        if (!el) return;
        el.textContent = '自动补采状态：累计入队 ' + (d.queued || 0) + ' 次，已补好 ' +
          (d.fixedRows || 0) + ' 张海报 / ' + (d.fixedGroups || 0) + ' 部片，' +
          '待处理 ' + (d.pending || 0) + '，暂未补到 ' + (d.failed || 0) + ' 次；' +
          '库内仍缺图约 ' + (d.badRows || 0) + ' 行' +
          (d.lastAt ? '（上次运行 ' + new Date(d.lastAt).toLocaleTimeString() + '）' : '') + '。';
      }).catch(function () {
        var el = $('#m-poster-auto');
        if (el) el.textContent = '自动补采状态：读取失败（不影响自动补采本身）';
      });

      $('#m-areas').onclick = function () {
        var btn = this; btn.disabled = true;
        $('#m-areas-out').textContent = '正在重建…';
        api('/api/admin/maintenance/rebuild-areas', { method: 'POST', body: {} })
          .then(function (d) {
            $('#m-areas-out').textContent = '完成：扫描 ' + d.videos + ' 部影片，写入 ' +
              d.indexed + ' 条索引，共 ' + d.areas + ' 个地区';
          })
          .catch(function (err) {
            toast(err.message, true);
            $('#m-areas-out').textContent = '重建失败';
          })
          .then(function () { btn.disabled = false; });
      };

      $('#m-merge').onclick = function () {
        var btn = this; btn.disabled = true;
        $('#m-merge-out').textContent = '正在重算…';
        api('/api/admin/maintenance/rebuild-title-keys', { method: 'POST', body: {} })
          .then(function (d) {
            $('#m-merge-out').textContent = '完成：扫描 ' + d.updated + ' 部，标题组 ' +
              d.groupsBefore + ' → ' + d.groupsAfter + '（合并 ' + d.merged + ' 组），代表行 ' +
              (d.reps == null ? '—' : d.reps) + ' 部，耗时 ' + d.ms + 'ms';
          })
          .catch(function (err) {
            toast(err.message, true);
            $('#m-merge-out').textContent = '重建失败';
          })
          .then(function () { btn.disabled = false; });
      };

      function runFixPosters(root) {
        var out = $('#m-poster-out');
        var btns = [$('#m-poster-movie'), $('#m-poster-all')];
        var rows = 0, groups = 0, failed = 0, rounds = 0;
        btns.forEach(function (b) { if (b) b.disabled = true; });
        out.textContent = '正在扫描并补图…';
        function done(msg) {
          out.textContent = msg;
          btns.forEach(function (b) { if (b) b.disabled = false; });
        }
        function step() {
          rounds += 1;
          api('/api/admin/maintenance/fix-posters', {
            method: 'POST', body: { root: root, limit: 10 }
          }).then(function (d) {
            rows += d.fixed || 0;
            groups += d.fixedGroups || 0;
            failed += d.failed || 0;
            out.textContent = '已补 ' + rows + ' 张海报（' + groups + ' 组，暂未补到 ' + failed + ' 组）…';
            if (d.remaining > 0 && rounds < 40) step();
            else done('完成：补好 ' + rows + ' 张海报 / ' + groups + ' 部片，暂未补到 ' + failed + ' 组（源站也没图，稍后可重试）');
          }).catch(function (err) {
            toast(err.message, true);
            done('修复中断：' + err.message);
          });
        }
        step();
      }
      $('#m-poster-movie').onclick = function () { runFixPosters('电影'); };
      $('#m-poster-all').onclick = function () { runFixPosters('all'); };

      $('#m-preview').onclick = function () {
        var btn = this; btn.disabled = true;
        api('/api/admin/maintenance/clean', { method: 'POST', body: collectOpts() })
          .then(function (d) {
            var list = (d.items || []).map(function (i) {
              var amt = i.bytes == null ? '—' : sizeHuman(i.bytes);
              return '<div>· ' + esc(i.label) + '：' + (i.rows == null ? '' : i.rows + ' 项，') + '约 ' + amt + '</div>';
            }).join('');
            $('#m-out').innerHTML = list
              ? '<b>预计释放约 ' + esc(d.estimateHuman) + '</b>' + list
              : '没有选中任何清理项';
          })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
      };

      $('#m-run').onclick = function () {
        var o = collectOpts();
        o.dryRun = false;
        var msg = '确定执行清理？';
        if (o.staleDays) msg = '将删除 ' + o.staleDays + ' 天未更新的采集影片，且不可撤销。确定继续？';
        if (!confirm(msg)) return;
        var btn = this; btn.disabled = true;
        $('#m-out').textContent = '清理中…（VACUUM 可能要几秒）';
        api('/api/admin/maintenance/clean', { method: 'POST', body: o })
          .then(function (d) {
            var fails = (d.actions || []).filter(function (a) { return !a.ok; });
            toast('清理完成，释放 ' + d.freedHuman);
            route();
            if (fails.length) console.warn('部分清理项失败', fails);
          })
          .catch(function (err) { toast(err.message, true); $('#m-out').textContent = ''; })
          .then(function () { btn.disabled = false; });
      };
    });
  }

  // ── 设置 ─────────────────────────────────────────────
  /** TVBox 订阅卡片：把本库包装成苹果CMS接口，电视端客户端直接连 */
  function tvboxHtml() {
    const host = location.hostname;
    const isLocal = host === 'localhost' || host === '127.0.0.1';
    const base = location.origin;
    const url = base + '/api/tvbox/config.json';
    return (
      '<div class="panel"><h2>TVBox 订阅（电视 / 手机客户端）</h2>' +
      '<p class="muted">在电视或手机上装 TVBox / 影视TV，把下面地址加到「配置地址」，就能直接浏览本库影片；' +
      '同一部片在多个源都有时会自动合并成多条线路，卡了可以换。</p>' +
      '<div class="row tvbox-row">' +
      '<input id="tvbox-url" readonly value="' + esc(url) + '" />' +
      '<button class="btn primary" id="tvbox-copy">复制地址</button>' +
      '<a class="btn ghost" href="' + esc(url) + '" target="_blank" rel="noopener">预览</a>' +
      '</div>' +
      (isLocal
        ? '<p class="muted" style="color:var(--warn)">现在是用 localhost 打开后台的，这个地址电视访问不到；请改用 NAS 的局域网 IP 打开后台再复制。</p>'
        : '') +
      '<p class="muted">电视和 NAS 需在同一局域网；NAS 换了 IP，地址要跟着改。</p></div>'
    );
  }

  function bindTvbox() {    const btn = $('#tvbox-copy');
    if (!btn) return;
    btn.onclick = function () {
      const input = $('#tvbox-url');
      input.select();
      const done = function () { toast('订阅地址已复制'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(input.value).then(done).catch(function () {
          input.select();
          document.execCommand('copy');
          done();
        });
      } else {
        input.select();
        document.execCommand('copy');
        done();
      }
    };
  }

  function viewSettings() {
    return api('/api/admin/settings').then(function (s) {
      var iptvCfg = { enabled: false, sources: [], epgs: [] };
      try { if (s.iptv) iptvCfg = JSON.parse(s.iptv); } catch (e) {}
      if (!iptvCfg.sources) iptvCfg.sources = [];
      if (!iptvCfg.epgs) iptvCfg.epgs = [];

      var iptvHtml =
        '<div class="panel"><h2>IPTV 直播源</h2>' +
        '<p class="muted">添加 M3U / TXT / 自定义(custom) 直播源，支持远程 URL 或粘贴内容；并可添加 EPG 节目源（XMLTV，支持 .gz 自动解压）。直播代理会放行内网地址，请仅在信任的内网环境开启。</p>' +
        '<div class="row between"><h3 style="margin:6px 0">频道源</h3><label><input type="checkbox" id="iptv-enabled" ' + (iptvCfg.enabled ? 'checked' : '') + ' style="width:auto"> 启用直播</label></div>' +
        '<div id="iptvSources"></div>' +
        '<button class="btn" id="iptv-add">+ 添加频道源</button>' +
        '<hr style="margin:18px 0;border:none;border-top:1px solid var(--line)">' +
        '<h3 style="margin:6px 0">EPG 节目源</h3>' +
        '<div id="iptvEpgs"></div>' +
        '<button class="btn" id="iptv-epg-add">+ 添加 EPG 源（XMLTV 地址）</button>' +
        '</div>';

      $('#view').innerHTML =
        tvboxHtml() +
        '<div class="panel"><h2>站点设置</h2>' +
        '<p class="muted">保存后刷新前台页面即可看到最新设置（前台页面已禁用缓存）。</p>' +
        '<div class="grid2">' + fieldHtml('站点名称', 'st-name', s.site_name) + fieldHtml('副标题', 'st-sub', s.site_subtitle) + '</div>' +
        fieldHtml('关键词', 'st-kw', s.site_keywords) +
        fieldHtml('描述', 'st-desc', s.site_description, { textarea: true, rows: 2 }) +
        '<div class="grid2">' + fieldHtml('备案号（可空）', 'st-icp', s.site_icp) + fieldHtml('播放页提示', 'st-player', s.player_notice) + '</div>' +
        fieldHtml('首页公告（可空）', 'st-ann', s.site_announcement, { textarea: true, rows: 3 }) +
        '<button class="btn primary" id="st-save">保存设置</button></div>' +
        iptvHtml +
        '<div class="panel"><h2>修改密码</h2>' +
        '<div class="grid3">' + fieldHtml('原密码', 'pw-old', '', { type: 'password' }) +
        fieldHtml('新密码（至少 8 位）', 'pw-new', '', { type: 'password' }) +
        '<div class="field"><span>&nbsp;</span><button class="btn" id="pw-save" style="width:100%">修改密码</button></div></div></div>';

      bindTvbox();

      $('#st-save').onclick = function () {
        api('/api/admin/settings', {
          method: 'PUT',
          body: {
            site_name: val('#st-name'), site_subtitle: val('#st-sub'), site_keywords: val('#st-kw'),
            site_description: val('#st-desc'), site_icp: val('#st-icp'),
            player_notice: val('#st-player'), site_announcement: val('#st-ann'),
          },
        }).then(function () { toast('已保存，刷新前台即可生效'); })
          .catch(function (err) { toast(err.message, true); });
      };
      $('#pw-save').onclick = function () {
        api('/api/auth/password', { method: 'POST', body: { oldPassword: val('#pw-old'), newPassword: val('#pw-new') } })
          .then(function () { toast('密码已修改'); $('#pw-old').value = ''; $('#pw-new').value = ''; })
          .catch(function (err) { toast(err.message, true); });
      };

      /* ---- IPTV 源管理 ---- */
      function srcRows() {
        if (!iptvCfg.sources.length) return '<p class="muted">还没有频道源</p>';
        return iptvCfg.sources.map(function (src, i) {
          return '<div class="kv"><span><b>' + esc(src.name) + '</b> <span class="muted">' + esc(src.type || 'm3u') +
            (src.url ? ' · URL' : ' · 内容') + (src.disabled ? ' · 已停用' : '') + '</span></span>' +
            '<span class="actions"><button class="btn sm" data-sedit="' + i + '">编辑</button>' +
            '<button class="btn sm danger" data-sdel="' + i + '">删除</button></span></div>';
        }).join('');
      }
      function epgRows() {
        if (!iptvCfg.epgs.length) return '<p class="muted">还没有 EPG 源</p>';
        return iptvCfg.epgs.map(function (e, i) {
          return '<div class="kv"><span><b>' + esc(e.name) + '</b> <span class="muted">' + esc(e.url || '') +
            (e.disabled ? ' · 已停用' : '') + '</span></span>' +
            '<span class="actions"><button class="btn sm" data-eedit="' + i + '">编辑</button>' +
            '<button class="btn sm danger" data-edel="' + i + '">删除</button></span></div>';
        }).join('');
      }
      function renderIptv() {
        $('#iptvSources').innerHTML = srcRows();
        $('#iptvEpgs').innerHTML = epgRows();
        $$('[data-sedit]').forEach(function (b) { b.onclick = function () { openSrcModal(parseInt(b.dataset.sedit, 10)); }; });
        $$('[data-sdel]').forEach(function (b) { b.onclick = function () { if (confirm('删除该频道源？')) { iptvCfg.sources.splice(parseInt(b.dataset.sdel, 10), 1); saveIptv(); } }; });
        $$('[data-eedit]').forEach(function (b) { b.onclick = function () { openEpgModal(parseInt(b.dataset.eedit, 10)); }; });
        $$('[data-edel]').forEach(function (b) { b.onclick = function () { if (confirm('删除该 EPG 源？')) { iptvCfg.epgs.splice(parseInt(b.dataset.edel, 10), 1); saveIptv(); } }; });
      }
      function saveIptv() {
        return api('/api/admin/settings', { method: 'PUT', body: { iptv: JSON.stringify(iptvCfg) } })
          .then(function () { toast('已保存 IPTV 配置'); renderIptv(); })
          .catch(function (err) { toast(err.message, true); });
      }
      function openSrcModal(idx) {
        var src = idx >= 0 ? iptvCfg.sources[idx] : {};
        var body =
          fieldHtml('名称', 'is-name', src.name || '', { placeholder: '如 移动IPTV' }) +
          '<div class="field"><span>类型</span><select id="is-type"><option value="m3u"' + (src.type !== 'txt' && src.type !== 'custom' ? ' selected' : '') + '>M3U 播放列表</option><option value="txt"' + (src.type === 'txt' ? ' selected' : '') + '>TXT 文本列表</option><option value="custom"' + (src.type === 'custom' ? ' selected' : '') + '>自定义（手动编排）</option></select></div>' +
          fieldHtml('源地址 URL（可空，留空则用下方内容）', 'is-url', src.url || '', { placeholder: 'http://.../playlist.m3u' }) +
          fieldHtml('内容粘贴（可空，URL 为空时使用）', 'is-content', src.content || '', { textarea: true, rows: 6, placeholder: '直接粘贴 m3u 或 txt 内容' });
        openModal(idx >= 0 ? '编辑频道源' : '添加频道源', body, function () {
          var name = val('#is-name');
          if (!name) throw new Error('请填写名称');
          var obj = { id: src.id || ('s' + Date.now()), name: name, type: val('#is-type'), url: val('#is-url'), content: document.getElementById('is-content').value, disabled: !!src.disabled };
          if (idx >= 0) iptvCfg.sources[idx] = obj; else iptvCfg.sources.push(obj);
          return saveIptv().then(function () { closeModal(); });
        });
      }
      function openEpgModal(idx) {
        var e = idx >= 0 ? iptvCfg.epgs[idx] : {};
        var body =
          fieldHtml('名称', 'ie-name', e.name || '', { placeholder: '如 央视EPG' }) +
          fieldHtml('XMLTV 地址（.xml 或 .xml.gz）', 'ie-url', e.url || '', { placeholder: 'http://.../epg.xml.gz' });
        openModal(idx >= 0 ? '编辑 EPG 源' : '添加 EPG 源', body, function () {
          var name = val('#ie-name');
          var url = val('#ie-url');
          if (!name || !url) throw new Error('名称和地址必填');
          var obj = { id: e.id || ('e' + Date.now()), name: name, url: url, disabled: false };
          if (idx >= 0) iptvCfg.epgs[idx] = obj; else iptvCfg.epgs.push(obj);
          return saveIptv().then(function () { closeModal(); });
        });
      }

      $('#iptv-enabled').onchange = function () { iptvCfg.enabled = this.checked; saveIptv(); };
      $('#iptv-add').onclick = function () { openSrcModal(-1); };
      $('#iptv-epg-add').onclick = function () { openEpgModal(-1); };
      renderIptv();
    });
  }

  // ── 下载管理 ─────────────────────────────────────────
  var dlTimer = null;
  var dlSel = { files: {}, jobs: {} };

  function fmtBytes(n) {
    return sizeHuman(Number(n) || 0);
  }
  function fmtWhen(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    var p2 = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
      p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function selCount(map) {
    return Object.keys(map).filter(function (k) { return map[k]; }).length;
  }
  function statePill(st) {
    var map = {
      running: ['下载中', 'primary'],
      queued: ['排队中', ''],
      done: ['已完成', 'ok'],
      error: ['失败', 'danger'],
      canceled: ['已取消', ''],
    };
    var it = map[st] || [st, ''];
    return '<span class="pill ' + it[1] + '">' + esc(it[0]) + '</span>';
  }

  function viewDownloads() {
    if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }
    dlSel = { files: {}, jobs: {} };
    var box = $('#view');
    box.innerHTML = '<p class="muted">加载中…</p>';

    function paint() {
      // 已经切到别的页面就别写了，否则会把当前页面内容覆盖掉
      if ((location.hash || '').indexOf('downloads') < 0) {
        if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }
        return Promise.resolve();
      }
      return Promise.all([api('/api/download/info'), api('/api/download/files')]).then(function (r) {
        var info = r[0], filesResp = r[1];
        var jobs = info.jobs || [];
        var files = filesResp.files || [];
        var running = jobs.filter(function (j) { return j.status === 'running'; });
        var queued = jobs.filter(function (j) { return j.status === 'queued'; });
        var errors = jobs.filter(function (j) { return j.status === 'error'; });

        // 正在写盘的文件不能算“已完成”（同名文件在下载途中会同时出现在两张表里）
        var activeFiles = {};
        running.concat(queued).forEach(function (j) { if (j.file) activeFiles[j.file] = true; });
        files = files.filter(function (f) { return !activeFiles[f.name]; });

        // 文件名 → 任务（用于在「已完成」里显示来源）
        var byFile = {};
        jobs.forEach(function (j) { if (j.file) byFile[j.file] = j; });

        var cards =
          '<div class="cards">' +
          [['正在下载', running.length], ['排队中', queued.length], ['已完成文件', files.length],
           ['失败', errors.length], ['占用空间', fmtBytes(filesResp.total)]]
            .map(function (c) {
              return '<div class="card"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div></div>';
            }).join('') +
          '</div>';

        var head =
          '<div class="panel"><div class="row between"><h2 style="margin:0">下载到 NAS</h2>' +
          '<div class="row" style="gap:8px">' +
          '<button class="btn ghost" data-act="reload">刷新</button>' +
          '<button class="btn ghost" data-act="archive">整理到分类目录</button>' +
          '<button class="btn ghost" data-act="clear-failed">清空失败记录</button>' +
          '<button class="btn danger" data-act="del-selected">删除选中（<span id="dl-selcount">0</span>）</button>' +
          '</div></div>' +
          '<p class="muted" style="margin:8px 0 0">落盘目录：<code>' + esc(info.dir) + '</code>（固定，不可修改）' +
          '<br>下载完成后会按分类自动搬到 <code>' + esc(info.libraryDir || '') + '/&lt;分类&gt;</code>（电影、电视剧、动漫…）；' +
          '多集剧（电视剧/动漫/短剧）再进一层片名文件夹，如 <code>动漫/凡人修仙传/</code>，已有同名文件夹就直接放进去、没有就新建。' +
          '<br>遇到取不到分类的会留在落盘目录，可点「整理到分类目录」手动归位（顺带把分类根下散落的分集收进片名文件夹）。' +
          '<br>并发上限 ' + info.maxRunning + ' 集；源站卡住或速度过慢会自动换源重试；同一集重新下载会先清掉旧文件，不会重复堆积。</p></div>';

        // 进行中 / 排队
        var liveRows = running.concat(queued).map(function (j) {
          var extra = '';
          if (j.status === 'running') {
            extra = fmtBytes(j.bytes) + (j.speed ? ' · ' + fmtBytes(j.speed) + '/s' : '') +
              (j.time ? ' · 已处理 ' + esc(j.time) : '');
          } else {
            extra = '<span class="muted">等待开始…</span>';
          }
          return '<tr>' +
            '<td><input type="checkbox" data-jsel="' + esc(j.id) + '"' + (dlSel.jobs[j.id] ? ' checked' : '') + ' style="width:auto" /></td>' +
            '<td>' + esc(j.title) + '<div class="muted">' + esc(j.epName) + '</div></td>' +
            '<td>' + statePill(j.status) + (j.note ? '<div class="muted">' + esc(j.note) + '</div>' : '') + '</td>' +
            '<td class="muted">' + (esc(j.altSource) || '本站') + (j.tries ? '（源 ' + esc(j.tries) + '）' : '') + '</td>' +
            '<td class="muted">' + extra + '</td>' +
            '<td><button class="btn sm danger" data-act="cancel" data-id="' + esc(j.id) + '">取消</button></td>' +
            '</tr>';
        }).join('');
        var liveTable =
          '<div class="panel"><h2>正在下载 / 排队</h2><table><thead><tr>' +
          '<th style="width:34px"><input type="checkbox" data-jall="1" style="width:auto" /></th>' +
          '<th>影片 / 集</th><th>状态</th><th>来源</th><th>进度</th><th style="width:80px">操作</th>' +
          '</tr></thead><tbody>' +
          (liveRows || '<tr><td colspan="6" class="empty">当前没有下载任务</td></tr>') +
          '</tbody></table></div>';

        // 已完成（以磁盘为准）
        var fileRows = files.map(function (f) {
          var j = byFile[f.name];
          return '<tr>' +
            '<td><input type="checkbox" data-fsel="' + esc(f.name) + '"' + (dlSel.files[f.name] ? ' checked' : '') + ' style="width:auto" /></td>' +
            '<td>' + esc(f.name) + (f.archived ? '<div class="muted">📁 ' + esc(f.dir || '已归档') + '</div>' : '') + '</td>' +
            '<td class="muted">' + fmtBytes(f.size) + '</td>' +
            '<td class="muted">' + fmtWhen(f.mtime) + '</td>' +
            '<td class="muted">' + (j && j.altSource ? esc(j.altSource) : '—') + '</td>' +
            '<td><button class="btn sm danger" data-act="del-file" data-name="' + esc(f.name) + '">删除</button></td>' +
            '</tr>';
        }).join('');
        var fileTable =
          '<div class="panel"><h2>已完成（' + files.length + '）</h2><table><thead><tr>' +
          '<th style="width:34px"><input type="checkbox" data-fall="1" style="width:auto" /></th>' +
          '<th>文件名</th><th>大小</th><th>完成时间</th><th>来源</th><th style="width:80px">操作</th>' +
          '</tr></thead><tbody>' +
          (fileRows || '<tr><td colspan="6" class="empty">下载目录还是空的</td></tr>') +
          '</tbody></table></div>';

        // 失败
        var errRows = errors.map(function (j) {
          return '<tr>' +
            '<td><input type="checkbox" data-jsel="' + esc(j.id) + '"' + (dlSel.jobs[j.id] ? ' checked' : '') + ' style="width:auto" /></td>' +
            '<td>' + esc(j.title) + '<div class="muted">' + esc(j.epName) + '</div></td>' +
            '<td class="err" style="max-width:340px">' + esc(j.error || '未知错误') + '</td>' +
            '<td class="muted">' + fmtWhen(j.finishedAt || j.createdAt) + '</td>' +
            '<td class="row" style="gap:6px">' +
            '<button class="btn sm" data-act="retry" data-id="' + esc(j.id) + '">重试</button>' +
            '<button class="btn sm ghost" data-act="drop" data-id="' + esc(j.id) + '">删除记录</button>' +
            '</td></tr>';
        }).join('');
        var errTable =
          '<div class="panel"><h2>失败（' + errors.length + '）</h2><table><thead><tr>' +
          '<th style="width:34px"></th><th>影片 / 集</th><th>原因</th><th>时间</th><th style="width:150px">操作</th>' +
          '</tr></thead><tbody>' +
          (errRows || '<tr><td colspan="5" class="empty">没有失败的任务</td></tr>') +
          '</tbody></table></div>';

        box.innerHTML = cards + head + liveTable + fileTable + errTable;
        updateSelCount();

        // 有任务在跑就继续轮询
        if (running.length || queued.length) {
          dlTimer = setTimeout(function () { paint().catch(function () {}); }, 3000);
        }
      });
    }

    function updateSelCount() {
      var n = selCount(dlSel.files) + selCount(dlSel.jobs);
      var el = $('#dl-selcount');
      if (el) el.textContent = String(n);
    }

    box.onchange = function (e) {
      var t = e.target;
      if (!t || t.tagName !== 'INPUT') return;
      if (t.dataset.fsel) { dlSel.files[t.dataset.fsel] = t.checked; updateSelCount(); return; }
      if (t.dataset.jsel) { dlSel.jobs[t.dataset.jsel] = t.checked; updateSelCount(); return; }
      if (t.dataset.fall) {
        $$('[data-fsel]').forEach(function (c) { c.checked = t.checked; dlSel.files[c.dataset.fsel] = t.checked; });
        updateSelCount();
        return;
      }
      if (t.dataset.jall) {
        $$('[data-jsel]').forEach(function (c) { c.checked = t.checked; dlSel.jobs[c.dataset.jsel] = t.checked; });
        updateSelCount();
      }
    };

    box.onclick = function (e) {
      var btn = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!btn) return;
      var act = btn.dataset.act;

      if (act === 'reload') {
        if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }
        paint().catch(function (err) { toast(err.message, true); });
        return;
      }
      if (act === 'archive') {
        if (!confirm('把下载目录里已有的成品按影片分类搬到影视库对应目录？多集剧会放进各自的片名文件夹里，文件不会删除。')) return;
        btn.disabled = true;
        api('/api/download/archive', { method: 'POST', body: {} })
          .then(function (d) {
            var msg = '已归档 ' + d.moved + ' 个文件';
            if (d.failed) msg += '，' + d.failed + ' 个没找到对应分类（留在下载目录）';
            if (d.grouped) msg += '；另有 ' + d.grouped + ' 个多集文件收进了片名文件夹';
            toast(msg);
            return paint();
          })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
        return;
      }
      if (act === 'clear-failed') {
        if (!confirm('清空所有失败 / 已取消的任务记录？（不会删除已下载文件）')) return;
        btn.disabled = true;
        api('/api/download/clear-failed', { method: 'POST', body: {} })
          .then(function (d) { toast('已清理 ' + d.cleared + ' 条记录'); return paint(); })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
        return;
      }
      if (act === 'cancel') {
        btn.disabled = true;
        api('/api/download/cancel', { method: 'POST', body: { id: btn.dataset.id } })
          .then(function () { toast('已取消'); return paint(); })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
        return;
      }
      if (act === 'retry') {
        btn.disabled = true;
        api('/api/download/retry', { method: 'POST', body: { id: btn.dataset.id } })
          .then(function () { toast('已重新排队（会自动挑选可用源）'); return paint(); })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
        return;
      }
      if (act === 'drop') {
        api('/api/download/clear-failed', { method: 'POST', body: {} })
          .then(function () { toast('已清理失败记录'); return paint(); })
          .catch(function (err) { toast(err.message, true); });
        return;
      }
      if (act === 'del-file') {
        if (!confirm('删除「' + btn.dataset.name + '」？')) return;
        api('/api/download/delete', { method: 'POST', body: { names: [btn.dataset.name] } })
          .then(function (d) { toast('已删除，释放 ' + fmtBytes(d.freed)); return paint(); })
          .catch(function (err) { toast(err.message, true); });
        return;
      }
      if (act === 'del-selected') {
        var names = Object.keys(dlSel.files).filter(function (k) { return dlSel.files[k]; });
        var ids = Object.keys(dlSel.jobs).filter(function (k) { return dlSel.jobs[k]; });
        if (!names.length && !ids.length) { toast('先勾选要删除的文件或任务', true); return; }
        if (!confirm('删除选中的 ' + (names.length + ids.length) + ' 项？（文件会从 NAS 上真删，不可恢复）')) return;
        var ops = [];
        if (names.length) ops.push(api('/api/download/delete', { method: 'POST', body: { names: names } }));
        if (ids.length) ops.push(api('/api/download/cancel', { method: 'POST', body: { ids: ids } }));
        btn.disabled = true;
        Promise.all(ops)
          .then(function (rs) {
            var freed = rs[0] && rs[0].freed ? rs[0].freed : 0;
            toast('已处理，释放 ' + fmtBytes(freed));
            dlSel = { files: {}, jobs: {} };
            return paint();
          })
          .catch(function (err) { toast(err.message, true); })
          .then(function () { btn.disabled = false; });
      }
    };

    return paint();
  }

  // ── 弹窗 ─────────────────────────────────────────────
  function openModal(title, bodyHtml, onSave) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = bodyHtml;
    $('#modal-hint').textContent = '';
    $('#modal').classList.remove('hidden');
    state.modalSave = onSave;
  }

  function closeModal() {
    $('#modal').classList.add('hidden');
    $('#modal-body').innerHTML = '';
    state.modalSave = null;
  }

  $('#modal-close').onclick = closeModal;
  $('#modal').addEventListener('click', function (e) { if (e.target.id === 'modal') closeModal(); });
  $('#modal-save').onclick = function () {
    if (!state.modalSave) return;
    $('#modal-hint').textContent = '';
    try {
      var p = state.modalSave();
      if (p && p.catch) p.catch(function (err) { $('#modal-hint').textContent = err.message; });
    } catch (err) {
      $('#modal-hint').textContent = err.message;
    }
  };

  function val(sel) {
    var node = $(sel);
    return node ? node.value.trim() : '';
  }

  // ── 启动 ─────────────────────────────────────────────
  api('/api/auth/me')
    .then(function (d) { showShell(d.user); })
    .catch(function () { showLogin(); });
})();

