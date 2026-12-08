(() => {
  'use strict';

  const STORAGE_KEY = 'controle_pecas_dados_v1';
  const THEME_KEY = 'controle_pecas_tema_v1';
  const DEFAULT_CARD_RATES = {
    debito: 1.4,
    x1: 3.2,
    x2: 4.6,
    x3: 5.4,
    x4: 6.2,
    x5: 7.0,
    x6: 7.8,
    x7: 8.6,
    x8: 9.4,
    x9: 10.2,
    x10: 11.0,
    x11: 11.8,
    x12: 12.6
  };

  let state = {
    version: 1,
    config: {
      nomeNegocio: 'Controle de Peças',
      estoqueBaixoLimite: 2,
      tema: 'dark',
      estadoOlx: 'estado-pe',
      geminiApiKey: '',
      taxasCartao: { ...DEFAULT_CARD_RATES }
    },
    pecas: [],
    vendas: [],
    caixa: [],
    notasFiscais: []
  };

  let activeTab = 'resumo';
  let resumoPeriodo = 'mes';
  let serverOnline = false;
  let serverInfo = null;
  let selectedPcParts = new Map();
  let pcPickerPool = [];
  let expandedPcs = new Set();
  let currentReceiptVendaId = null;

  // Estado temporário de Notas Fiscais e Editor de Tarja Preta
  let draftNotaFile = null;        // { name, type, dataUrl }
  let draftNotaClienteUrl = null;  // dataUrl JPEG tarjado
  let currentViewerNotaId = null;
  let currentViewerBlobUrl = null;
  let currentNotasPcContext = null; // { id, nome, componentes }
  let redactorContext = null;       // { mode: 'draft' | 'saved', notaId, img, rects: [], drawing: false, startX, startY, curX, curY }
  let pdfJsPromise = null;

  // Estado do modo Nuvem (Supabase)
  const supaCfg = window.SUPABASE_CONFIG || {};
  const isCloudConfigured = Boolean(
    supaCfg.url &&
    supaCfg.anonKey &&
    String(supaCfg.url).trim() !== '' &&
    String(supaCfg.anonKey).trim() !== ''
  );
  let supabaseClient = null;
  let currentUser = null;
  let authMode = 'login';
  let isSyncing = false;

  // =========================================================================
  // Utilitários
  // =========================================================================
  const $ = (id) => document.getElementById(id);

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function todayISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function addDaysISO(baseIso, days) {
    const base = baseIso ? new Date(baseIso + 'T12:00:00') : new Date();
    base.setDate(base.getDate() + days);
    const y = base.getFullYear();
    const m = String(base.getMonth() + 1).padStart(2, '0');
    const d = String(base.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function addMonthsISO(baseIso, months) {
    const base = baseIso ? new Date(baseIso + 'T12:00:00') : new Date();
    base.setMonth(base.getMonth() + months);
    const y = base.getFullYear();
    const m = String(base.getMonth() + 1).padStart(2, '0');
    const d = String(base.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function daysBetweenISO(fromIso, toIso = todayISO()) {
    if (!fromIso || !toIso) return 0;
    const d1 = new Date(fromIso + 'T12:00:00');
    const d2 = new Date(toIso + 'T12:00:00');
    return Math.round((d2 - d1) / (1000 * 60 * 60 * 24));
  }

  async function copyToClipboard(text, successMsg = 'Copiado!') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, 'success');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(successMsg, 'success');
    }
  }

  function getVendaRecebidoEPendente(v) {
    if (Array.isArray(v.parcelas) && v.parcelas.length > 0) {
      const entrada = Number(v.entradaValor) || 0;
      const pagas = v.parcelas.filter((p) => p.pago).reduce((s, p) => s + (Number(p.valor) || 0), 0);
      const pendentes = v.parcelas.filter((p) => !p.pago).reduce((s, p) => s + (Number(p.valor) || 0), 0);
      return {
        recebido: Number((entrada + pagas).toFixed(2)),
        pendente: Number(pendentes.toFixed(2))
      };
    }
    if (v.statusPagamento === 'pendente') {
      const pend = v.isTroca ? Number(v.valorVolta) || 0 : Number(v.vendaTotal) || 0;
      return { recebido: 0, pendente: Number(pend.toFixed(2)) };
    }
    const total = v.isTroca ? (v.tipoVolta === 'recebo' ? Number(v.valorVolta) || 0 : 0) : Number(v.vendaTotal) || 0;
    return { recebido: Number(total.toFixed(2)), pendente: 0 };
  }

  function formatMoney(val) {
    const num = Number(val) || 0;
    return num.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function formatDateBR(iso) {
    if (!iso) return '-';
    const parts = iso.split('-');
    if (parts.length !== 3) return iso;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeText(str) {
    return String(str ?? '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  function isInPeriod(dateIso, period) {
    if (period === 'tudo') return true;
    if (!dateIso) return false;
    const today = todayISO();
    if (period === 'hoje') return dateIso === today;

    const d = new Date(dateIso + 'T12:00:00');
    const now = new Date(today + 'T12:00:00');
    if (period === 'semana') {
      const diffDays = (now - d) / (1000 * 60 * 60 * 24);
      return diffDays >= 0 && diffDays <= 6;
    }
    if (period === 'mes') {
      return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    }
    return true;
  }

  function periodLabel(period) {
    return { hoje: 'Hoje', semana: 'Últimos 7 dias', mes: 'Este mês', tudo: 'Todo o período' }[period] || 'Período';
  }

  function showToast(msg, type = 'default') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s';
      setTimeout(() => el.remove(), 220);
    }, 2800);
  }

  // =========================================================================
  // Persistência (Supabase Nuvem OU API local + fallback localStorage)
  // =========================================================================
  function updateSyncBadges(online, customText = null) {
    serverOnline = online;
    const text = customText || (online ? (isCloudConfigured ? 'Nuvem sincronizada' : 'Sincronizado') : 'Modo local');
    ['syncBadgeDesktop', 'syncBadgeMobile'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.textContent = text;
      el.classList.toggle('offline', !online);
    });
  }

  function translateAuthError(msg) {
    const m = String(msg || '').toLowerCase();
    if (m.includes('invalid login credentials')) return 'E-mail ou senha incorretos.';
    if (m.includes('email not confirmed')) return 'Confirme seu e-mail pelo link enviado (ou desative "Confirm email" no Supabase).';
    if (m.includes('user already registered')) return 'Este e-mail já possui conta. Clique na aba "Entrar".';
    if (m.includes('password should be at least')) return 'A senha precisa ter pelo menos 6 caracteres.';
    if (m.includes('unable to validate email')) return 'Digite um e-mail válido.';
    return msg || 'Ocorreu um erro ao autenticar. Tente novamente.';
  }

  function showAuthMsg(text, type = 'error') {
    const el = $('authMsg');
    el.textContent = text;
    el.className = `auth-msg ${type}`;
    el.hidden = false;
  }

  function hideAuthMsg() {
    $('authMsg').hidden = true;
  }

  function showAuthScreen() {
    $('authScreen').hidden = false;
    $('appShell').hidden = true;
  }

  function showAppShell() {
    $('authScreen').hidden = true;
    $('appShell').hidden = false;
  }

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#0b1120' : '#0f766e');
    const label = t === 'dark' ? '☀️ Mudar para Claro' : '🌙 Mudar para Escuro';
    ['btnToggleThemeSidebar', 'btnToggleThemeConfig'].forEach((id) => {
      const el = $(id);
      if (el) el.textContent = label;
    });
  }

  async function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    state.config.tema = next;
    applyTheme(next);
    await saveData();
  }

  function normalizeState(raw) {
    const safe = raw && typeof raw === 'object' ? raw : {};
    const savedTheme = safe.config?.tema || localStorage.getItem(THEME_KEY) || 'dark';
    return {
      version: 1,
      config: {
        nomeNegocio: safe.config?.nomeNegocio || 'Controle de Peças',
        estoqueBaixoLimite: Number.isFinite(Number(safe.config?.estoqueBaixoLimite))
          ? Number(safe.config.estoqueBaixoLimite)
          : 2,
        tema: savedTheme === 'light' ? 'light' : 'dark',
        estadoOlx: safe.config?.estadoOlx !== undefined && safe.config?.estadoOlx !== '' ? safe.config.estadoOlx : 'estado-pe',
        geminiApiKey: safe.config?.geminiApiKey || '',
        taxasCartao: { ...DEFAULT_CARD_RATES, ...(safe.config?.taxasCartao || {}) }
      },
      pecas: Array.isArray(safe.pecas) ? safe.pecas : [],
      vendas: Array.isArray(safe.vendas) ? safe.vendas : [],
      caixa: Array.isArray(safe.caixa) ? safe.caixa : [],
      notasFiscais: Array.isArray(safe.notasFiscais) ? safe.notasFiscais : []
    };
  }

  function simplifySearchQuery(rawText, categoria = '') {
    let base = String(rawText || '').split('—')[0].split('|')[0];
    base = normalizeText(base)
      .replace(/\(.*?\)/g, ' ')
      .replace(/(\d+)\s+(gb|tb|mb|w|mhz|ghz)\b/g, '$1$2')
      .replace(/[^a-z0-9.\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const cat = normalizeText(categoria || '');
    const full = `${base} ${cat}`.trim();

    // 1. Placa de Vídeo -> busca modelo principal (ex: rtx 3060, gtx 1660 super, rx 580)
    const gpuMatch = full.match(/\b((?:rtx|gtx|rx|gt)\s*\d{3,4}(?:\s*(?:ti|super|xt|xtx))?)\b/);
    if (gpuMatch) {
      return gpuMatch[1].replace(/\s+/g, ' ').trim();
    }

    // 2. Memória RAM -> ex: memoria ram 4gb ddr4
    if (full.includes('ram') || full.includes('memoria') || /\bddr[2345]\b/.test(full)) {
      const cap = full.match(/\b(\d+\s*gb)\b/);
      const ddr = full.match(/\b(ddr[2345]l?)\b/);
      const isNote = full.includes('notebook') || full.includes('sodimm');
      const parts = ['memoria ram'];
      if (cap) parts.push(cap[1].replace(/\s+/g, ''));
      if (ddr) parts.push(ddr[1]);
      if (isNote) parts.push('notebook');
      return parts.join(' ');
    }

    // 3. Processador -> ex: ryzen 5 5600g, i5 10400f
    const ryzenMatch = full.match(/\b(ryzen\s*[3579]\s*\d{4}[a-z0-9]*)\b/);
    if (ryzenMatch && !full.includes('notebook') && !full.includes('pc ')) {
      return ryzenMatch[1].replace(/\s+/g, ' ').trim();
    }
    const intelMatch = full.match(/\b(i[3579][-\s]*\d{4,5}[a-z0-9]*)\b/);
    if (intelMatch && !full.includes('notebook') && !full.includes('pc ')) {
      return intelMatch[1].replace(/[-\s]+/g, ' ').trim();
    }

    // 4. Fonte -> ex: fonte 550w
    if (full.includes('fonte') || full.includes('psu')) {
      const watts = full.match(/\b(\d{3,4}w)\b/);
      if (watts) return `fonte ${watts[1]}`;
    }

    // 5. SSD / HD -> ex: ssd 480gb, ssd nvme 500gb, hd 1tb
    if (full.includes('ssd') || full.includes('nvme') || /\bhd\b/.test(full)) {
      const cap = full.match(/\b(\d+(?:gb|tb))\b/);
      const tipo = full.includes('nvme') ? 'ssd nvme' : full.includes('ssd') ? 'ssd' : 'hd';
      if (cap) return `${tipo} ${cap[1]}`;
    }

    // 6. Placa-mãe -> ex: placa mae b450, placa mae h510
    if (full.includes('placa mae') || full.includes('placa-mae') || full.includes('motherboard')) {
      const chip = full.match(/\b([abhxz]\d{3}m?)\b/);
      if (chip) return `placa mae ${chip[1]}`;
      const sock = full.match(/\b(am[45]|lga\s*\d{4})\b/);
      if (sock) return `placa mae ${sock[1].replace(/\s+/g, '')}`;
    }

    // 7. Notebook -> ex: notebook dell i5 (sem número de modelo longo que zera resultados)
    if (full.includes('notebook') || full.includes('laptop')) {
      const marcas = ['dell', 'lenovo', 'acer', 'hp', 'asus', 'samsung', 'apple', 'macbook', 'positivo', 'vaio', 'msi', 'avell'];
      const marca = marcas.find((m) => full.includes(m));
      const cpu = full.match(/\b(i[3579]|ryzen\s*[3579]|celeron|pentium)\b/);
      const parts = ['notebook'];
      if (marca) parts.push(marca);
      if (cpu) parts.push(cpu[1].replace(/\s+/g, ' '));
      if (parts.length >= 2) return parts.join(' ');
    }

    // 8. Fallback geral: remove frequências, termos de marketing e limita a 3 palavras-chave
    const stopWords = new Set([
      'de', 'da', 'do', 'para', 'com', 'sem', 'em', 'e', 'ou',
      'usado', 'usada', 'novo', 'nova', 'seminovo', 'seminova', 'lacrado', 'lacrada',
      'revisado', 'revisada', 'testado', 'testada', 'original', 'barato', 'otimo', 'estado',
      'aceito', 'troca', 'garantia', 'completo', 'completa', 'gamer', 'pc', 'computador',
      'mhz', 'ghz', 'cl14', 'cl15', 'cl16', 'cl18', 'pfc', 'ativo', 'plus', 'bronze', 'gold', 'white',
      'v2', 'v3', 'rev', 'oem', 'box'
    ]);

    const tokens = base
      .split(' ')
      .filter((tok) => tok && !stopWords.has(tok) && !/^\d+mhz$/.test(tok) && !/^\d+ghz$/.test(tok) && !/^\d{4,}$/.test(tok));

    return (tokens.slice(0, 3).join(' ') || base.split(' ').slice(0, 3).join(' ')).trim();
  }

  function getOlxSearchUrl(query) {
    const q = encodeURIComponent(String(query || '').trim());
    const estado = (state.config.estadoOlx || 'estado-pe').trim();
    if (estado === '__brasil__') {
      return `https://www.olx.com.br/brasil?q=${q}`;
    }
    return `https://www.olx.com.br/${estado}?q=${q}`;
  }

  function getFacebookSearchUrl(query) {
    return `https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(String(query || '').trim())}`;
  }

  function getMlSearchUrl(query) {
    const slug = String(query || '').trim().replace(/\s+/g, '-');
    return `https://lista.mercadolivre.com.br/${encodeURIComponent(slug)}`;
  }

  function openExternalSearch(site, query, categoria = '') {
    const raw = String(query || '').trim();
    if (!raw) {
      showToast('Digite o nome da peça antes de pesquisar o preço.', 'error');
      return;
    }
    const simplified = simplifySearchQuery(raw, categoria);
    const url =
      site === 'olx'
        ? getOlxSearchUrl(simplified)
        : site === 'fb'
          ? getFacebookSearchUrl(simplified)
          : getMlSearchUrl(simplified);
    showToast(`🔍 Pesquisando "${simplified}"...`);
    window.open(url, '_blank', 'noopener');
  }

  async function loadDataFromCloud(silent = false) {
    if (!supabaseClient || !currentUser || isSyncing) return;
    isSyncing = true;
    updateSyncBadges(true, 'Sincronizando...');
    try {
      const { data, error } = await supabaseClient
        .from('app_dados')
        .select('dados')
        .eq('user_id', currentUser.id)
        .maybeSingle();

      if (error) throw error;

      if (data && data.dados && Object.keys(data.dados).length > 0) {
        state = normalizeState(data.dados);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } else {
        // Primeira vez nesta conta: verifica se há dados locais para migrar
        let initial = normalizeState({});
        const localRaw = localStorage.getItem(STORAGE_KEY);
        if (localRaw) {
          try {
            const parsed = normalizeState(JSON.parse(localRaw));
            const temDadosLocais = parsed.pecas.length > 0 || parsed.vendas.length > 0 || parsed.caixa.length > 0;
            if (temDadosLocais && confirm('Encontramos dados salvos neste navegador. Deseja enviar esses dados para a sua conta na nuvem?')) {
              initial = parsed;
            }
          } catch {}
        }
        state = initial;
        await supabaseClient.from('app_dados').upsert({
          user_id: currentUser.id,
          dados: state,
          atualizado_em: new Date().toISOString()
        });
      }

      updateSyncBadges(true, 'Nuvem sincronizada');
      renderAll();
    } catch (err) {
      updateSyncBadges(false, 'Erro na nuvem');
      if (!silent) {
        showToast('Erro ao carregar da nuvem: ' + (err.message || err), 'error');
      }
    } finally {
      isSyncing = false;
    }
  }

  async function loadData(silent = false) {
    if (isCloudConfigured && supabaseClient) {
      await loadDataFromCloud(silent);
      return;
    }

    try {
      const res = await fetch('./api/data', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      state = normalizeState(data);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      updateSyncBadges(true);
    } catch (err) {
      const local = localStorage.getItem(STORAGE_KEY);
      if (local) {
        try {
          state = normalizeState(JSON.parse(local));
        } catch {}
      }
      updateSyncBadges(false);
      if (!silent) {
        console.warn('Usando armazenamento local:', err);
      }
    }
    renderAll();
  }

  async function saveData() {
    const json = JSON.stringify(state, null, 2);
    localStorage.setItem(STORAGE_KEY, json);

    if (isCloudConfigured && supabaseClient && currentUser) {
      renderAll();
      updateSyncBadges(true, 'Salvando...');
      try {
        const { error } = await supabaseClient.from('app_dados').upsert({
          user_id: currentUser.id,
          dados: state,
          atualizado_em: new Date().toISOString()
        });
        if (error) throw error;
        updateSyncBadges(true, 'Nuvem sincronizada');
      } catch (err) {
        updateSyncBadges(false, 'Falha ao sincronizar');
        showToast('Erro ao salvar na nuvem: ' + (err.message || 'verifique sua internet'), 'error');
      }
      return;
    }

    try {
      const res = await fetch('./api/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json
      });
      if (!res.ok) throw new Error('Falha ao salvar');
      updateSyncBadges(true);
    } catch (err) {
      updateSyncBadges(false);
    }
    renderAll();
  }

  async function loadServerInfo() {
    if (isCloudConfigured) {
      $('tituloCardAcesso').textContent = '🌐 Link do Aplicativo (Qualquer Lugar)';
      $('textoCardAcesso').textContent = 'Abra este mesmo endereço em qualquer computador ou celular e entre com seu e-mail e senha:';
      $('urlCelular').textContent = window.location.href.split('#')[0].split('?')[0];
      return;
    }

    try {
      const res = await fetch('./api/info', { cache: 'no-store' });
      if (res.ok) {
        serverInfo = await res.json();
        $('tituloCardAcesso').textContent = '📱 Usar no Celular (Mesmo Wi-Fi)';
        $('textoCardAcesso').textContent = 'Com este computador ligado e o sistema aberto, acesse o endereço abaixo no celular na mesma rede Wi-Fi:';
        $('urlCelular').textContent = serverInfo.urlRede || window.location.origin;
        return;
      }
    } catch {}
    $('urlCelular').textContent = window.location.href.split('#')[0].split('?')[0];
  }

  // =========================================================================
  // Cálculos Financeiros
  // =========================================================================
  function getSaldoCaixa() {
    return state.caixa.reduce((acc, item) => {
      const v = Number(item.valor) || 0;
      return item.tipo === 'entrada' ? acc + v : acc - v;
    }, 0);
  }

  function getValorEstoqueTotal() {
    return state.pecas.reduce((acc, p) => {
      const qtd = Number(p.quantidadeAtual) || 0;
      const custo = Number(p.valorPago) || 0;
      return acc + qtd * custo;
    }, 0);
  }

  function getUnidadesEmEstoque() {
    return state.pecas.reduce((acc, p) => acc + (Number(p.quantidadeAtual) || 0), 0);
  }

  // =========================================================================
  // Renderização Geral
  // =========================================================================
  function renderAll() {
    applyTheme(state.config.tema || 'dark');
    const nome = state.config.nomeNegocio || 'Controle de Peças';
    $('sidebarBusinessName').textContent = nome;
    $('mobileBusinessName').textContent = nome;
    document.title = nome;

    const disponiveis = state.pecas.filter((p) => (Number(p.quantidadeAtual) || 0) > 0).length;
    $('navEstoqueCount').textContent = disponiveis;
    if ($('navNotasCount')) $('navNotasCount').textContent = state.notasFiscais.length;

    renderResumo();
    renderCategoryOptions();
    renderEstoque();
    renderVendas();
    renderCaixa();
    renderNotaLojaOptions();
    renderNotas();
    renderConfigForm();
  }

  // -------------------------------------------------------------------------
  // Aba: Visão Geral
  // -------------------------------------------------------------------------
  function renderResumo() {
    const saldoCaixa = getSaldoCaixa();
    const valorEstoque = getValorEstoqueTotal();
    const unidadesEstoque = getUnidadesEmEstoque();
    const pecasDisponiveis = state.pecas.filter((p) => p.quantidadeAtual > 0).length;

    const vendasPeriodo = state.vendas.filter((v) => isInPeriod(v.dataVenda, resumoPeriodo));
    const faturamento = vendasPeriodo.reduce((s, v) => s + (Number(v.vendaTotal) || 0), 0);
    const lucro = vendasPeriodo.reduce((s, v) => s + (Number(v.lucro) || 0), 0);
    const custoVendido = vendasPeriodo.reduce((s, v) => s + (Number(v.custoTotal) || 0), 0);
    const margem = faturamento > 0 ? (lucro / faturamento) * 100 : 0;

    const kpiCaixaEl = $('kpiSaldoCaixa');
    kpiCaixaEl.textContent = formatMoney(saldoCaixa);
    kpiCaixaEl.classList.toggle('negative', saldoCaixa < 0);
    $('kpiSaldoCaixaSub').textContent = `${state.caixa.length} movimentações registradas`;

    $('kpiValorEstoque').textContent = formatMoney(valorEstoque);
    $('kpiValorEstoqueSub').textContent = `${pecasDisponiveis} itens (${unidadesEstoque} un. disponíveis)`;

    const totalAReceberGeral = state.vendas.reduce((s, v) => s + getVendaRecebidoEPendente(v).pendente, 0);

    $('kpiFaturamento').textContent = formatMoney(faturamento);
    $('kpiFaturamentoSub').textContent =
      totalAReceberGeral > 0
        ? `${vendasPeriodo.length} venda(s) • A receber: ${formatMoney(totalAReceberGeral)}`
        : `${vendasPeriodo.length} venda(s) • Custo: ${formatMoney(custoVendido)}`;

    const kpiLucroEl = $('kpiLucro');
    kpiLucroEl.textContent = formatMoney(lucro);
    kpiLucroEl.classList.toggle('negative', lucro < 0);
    $('kpiLucroSub').textContent = `Margem média: ${margem.toFixed(1).replace('.', ',')}%`;

    $('badgePeriodoPgto').textContent = periodLabel(resumoPeriodo);

    // Breakdown por forma de pagamento (considera valores realmente recebidos)
    const pgtoMap = {};
    state.vendas.forEach((v) => {
      if (Array.isArray(v.parcelas) && v.parcelas.length > 0) {
        const entrada = Number(v.entradaValor) || 0;
        if (entrada > 0 && isInPeriod(v.dataVenda, resumoPeriodo)) {
          const k = v.entradaFormaPagamento || 'Dinheiro';
          pgtoMap[k] = (pgtoMap[k] || 0) + entrada;
        }
        v.parcelas.forEach((par) => {
          if (par.pago && isInPeriod(par.dataPagamento || v.dataVenda, resumoPeriodo)) {
            const k = par.formaPagamento || 'Pix';
            pgtoMap[k] = (pgtoMap[k] || 0) + (Number(par.valor) || 0);
          }
        });
        return;
      }
      if (!isInPeriod(v.dataVenda, resumoPeriodo)) return;
      if (v.statusPagamento === 'pendente') return;
      let valorRecebido = Number(v.vendaTotal) || 0;
      if (v.isTroca) {
        valorRecebido = v.tipoVolta === 'recebo' ? Number(v.valorVolta) || 0 : 0;
      }
      if (valorRecebido <= 0) return;
      const k = v.formaPagamento || 'Outro';
      pgtoMap[k] = (pgtoMap[k] || 0) + valorRecebido;
    });
    const pgtoEntries = Object.entries(pgtoMap).sort((a, b) => b[1] - a[1]);
    const pgtoContainer = $('resumoPagamentos');
    if (pgtoEntries.length === 0) {
      pgtoContainer.innerHTML = `<p class="text-muted">Nenhuma venda registrada neste período.</p>`;
    } else {
      const totalPgto = pgtoEntries.reduce((s, [, val]) => s + val, 0) || 1;
      pgtoContainer.innerHTML = pgtoEntries
        .map(([forma, val]) => {
          const pct = Math.round((val / totalPgto) * 100);
          return `
            <div>
              <div class="pgto-row-top">
                <span><strong>${escapeHtml(forma)}</strong></span>
                <span>${formatMoney(val)} <small class="text-muted">(${pct}%)</small></span>
              </div>
              <div class="pgto-bar-track">
                <div class="pgto-bar-fill" style="width:${pct}%"></div>
              </div>
            </div>
          `;
        })
        .join('');
    }

    // Próximos Recebimentos & Gráfico Mensal
    renderProximosRecebimentos();
    renderGraficoMensal();

    // Últimas vendas
    const ultimas = [...state.vendas]
      .sort((a, b) => (b.dataVenda || '').localeCompare(a.dataVenda || '') || (b.criadoEm || '').localeCompare(a.criadoEm || ''))
      .slice(0, 5);
    const ultimasEl = $('resumoUltimasVendas');
    if (ultimas.length === 0) {
      ultimasEl.innerHTML = `<p class="text-muted">Você ainda não registrou nenhuma venda. Cadastre uma peça e clique em <strong>Vender</strong>.</p>`;
    } else {
      ultimasEl.innerHTML = `<div class="cards-list">${ultimas.map((v) => renderVendaCard(v, true)).join('')}</div>`;
    }
  }

  function renderProximosRecebimentos() {
    const card = $('cardProximosRecebimentos');
    const listEl = $('listaProximosRecebimentos');
    const hoje = todayISO();
    const itens = [];

    state.vendas.forEach((v) => {
      if (Array.isArray(v.parcelas) && v.parcelas.length > 0) {
        v.parcelas.forEach((par, idx) => {
          if (!par.pago) {
            itens.push({
              vendaId: v.id,
              parcelaId: par.id,
              titulo: `${v.pecaNome} (Parcela ${idx + 1}/${v.parcelas.length})`,
              pecaNome: v.pecaNome,
              cliente: v.cliente || 'Cliente',
              valor: Number(par.valor) || 0,
              dataPrevista: par.dataPrevista || v.dataVenda || hoje
            });
          }
        });
      } else if (v.statusPagamento === 'pendente') {
        const valor = v.isTroca ? Number(v.valorVolta) || 0 : Number(v.vendaTotal) || 0;
        if (valor > 0) {
          itens.push({
            vendaId: v.id,
            parcelaId: '',
            titulo: v.isTroca ? `Volta de troca: ${v.pecaNome}` : v.pecaNome,
            pecaNome: v.pecaNome,
            cliente: v.cliente || 'Cliente',
            valor,
            dataPrevista: v.dataVenda || hoje
          });
        }
      }
    });

    if (itens.length === 0) {
      card.hidden = true;
      return;
    }

    itens.sort((a, b) => (a.dataPrevista || '').localeCompare(b.dataPrevista || ''));
    const total = itens.reduce((s, i) => s + i.valor, 0);
    $('badgeTotalAReceber').textContent = `Total: ${formatMoney(total)}`;
    card.hidden = false;

    listEl.innerHTML = itens
      .map((item) => {
        const diffDias = daysBetweenISO(hoje, item.dataPrevista); // negativo = atrasada
        let statusClass = '';
        let badge = `<span class="badge badge-blue">📅 ${formatDateBR(item.dataPrevista)}${diffDias > 0 ? ` (em ${diffDias}d)` : ''}</span>`;
        if (diffDias < 0) {
          statusClass = 'atrasada';
          badge = `<span class="badge badge-red">⚠️ Atrasada há ${Math.abs(diffDias)}d (${formatDateBR(item.dataPrevista)})</span>`;
        } else if (diffDias === 0) {
          statusClass = 'hoje';
          badge = `<span class="badge badge-warning">🔔 Vence hoje (${formatDateBR(item.dataPrevista)})</span>`;
        }

        const msgWpp = encodeURIComponent(
          `Olá ${item.cliente !== 'Cliente' ? item.cliente : ''}, tudo bem? Passando apenas para lembrar do pagamento combinado de ${formatMoney(item.valor)} referente a ${item.pecaNome}, previsto para o dia ${formatDateBR(item.dataPrevista)}. Qualquer dúvida estou à disposição!`
        );

        return `
          <div class="receivable-row ${statusClass}">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:3px;">
                ${badge}
                <strong>${escapeHtml(item.cliente)}</strong>
                <span class="text-muted">• ${escapeHtml(item.titulo)}</span>
              </div>
              <strong class="text-green">${formatMoney(item.valor)}</strong>
            </div>
            <div class="item-actions">
              <button class="btn btn-sm btn-outline" data-action="copiar-lembrete" data-msg="${msgWpp}">💬 Lembrete</button>
              <button class="btn btn-sm btn-success" data-action="${item.parcelaId ? 'receber-parcela' : 'receber-venda'}" data-id="${item.vendaId}" data-parcela-id="${item.parcelaId}">✓ Receber</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderGraficoMensal() {
    const container = $('graficoMensal');
    if (!container) return;

    const nomesMeses = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const hoje = new Date();
    const meses = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      meses.push({ ym, label: nomesMeses[d.getMonth()], fat: 0, lucro: 0 });
    }

    state.vendas.forEach((v) => {
      if (!v.dataVenda) return;
      const ym = v.dataVenda.slice(0, 7);
      const bucket = meses.find((m) => m.ym === ym);
      if (bucket) {
        bucket.fat += Number(v.vendaTotal) || 0;
        bucket.lucro += Number(v.lucro) || 0;
      }
    });

    const maxVal = Math.max(1, ...meses.map((m) => Math.max(m.fat, Math.abs(m.lucro))));
    const fmtCompact = (n) => {
      if (Math.abs(n) >= 1000) return `R$${(n / 1000).toFixed(1).replace('.', ',')}k`;
      return `R$${Math.round(n)}`;
    };

    container.innerHTML = meses
      .map((m) => {
        const hFat = m.fat > 0 ? Math.max(8, Math.round((m.fat / maxVal) * 100)) : 4;
        const hLucro = m.lucro !== 0 ? Math.max(8, Math.round((Math.abs(m.lucro) / maxVal) * 100)) : 4;
        return `
          <div class="chart-col" title="${m.label}: Vendas ${formatMoney(m.fat)} | Lucro ${formatMoney(m.lucro)}">
            <div class="chart-bars">
              <div class="chart-bar chart-bar-fat" style="height:${hFat}%"></div>
              <div class="chart-bar ${m.lucro < 0 ? 'chart-bar-loss' : 'chart-bar-lucro'}" style="height:${hLucro}%"></div>
            </div>
            <div class="chart-month-label">${m.label}</div>
            <div class="chart-values">
              <div>${fmtCompact(m.fat)}</div>
              <div class="${m.lucro >= 0 ? 'text-green' : 'text-red'}">${fmtCompact(m.lucro)}</div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Aba: Estoque de Peças
  // -------------------------------------------------------------------------
  function renderCategoryOptions() {
    const select = $('filtroCategoria');
    const current = select.value;
    const cats = [...new Set(state.pecas.map((p) => (p.categoria || '').trim()).filter(Boolean))].sort();
    select.innerHTML =
      `<option value="">Todas categorias</option>` +
      cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if (cats.includes(current)) select.value = current;
  }

  function renderEstoque() {
    const busca = normalizeText($('buscaPeca').value.trim());
    const cat = $('filtroCategoria').value;
    const tipo = $('filtroTipo').value;
    const status = $('filtroStatusEstoque').value;

    const filtradas = state.pecas
      .filter((p) => {
        if (busca) {
          const hay = normalizeText(`${p.nome} ${p.codigo} ${p.categoria} ${p.fornecedor} ${p.observacao}`);
          if (!hay.includes(busca)) return false;
        }
        if (cat && (p.categoria || '') !== cat) return false;
        if (tipo === 'pc' && !p.isKit) return false;
        if (tipo === 'multipla' && (p.isKit || p.tipo !== 'multipla')) return false;
        if (tipo === 'unica' && (p.isKit || p.tipo !== 'unica')) return false;
        if (status === 'disponiveis' && p.quantidadeAtual <= 0) return false;
        if (status === 'paradas' && !(p.quantidadeAtual > 0 && daysBetweenISO(p.dataEntrada) >= 30)) return false;
        if (status === 'anunciadas' && !(p.quantidadeAtual > 0 && (p.anuncioOlx || p.anuncioFb))) return false;
        if (status === 'nao_anunciadas' && !(p.quantidadeAtual > 0 && !p.anuncioOlx && !p.anuncioFb)) return false;
        if (status === 'esgotadas' && p.quantidadeAtual > 0) return false;
        return true;
      })
      .sort((a, b) => {
        if ((a.quantidadeAtual > 0) !== (b.quantidadeAtual > 0)) {
          return a.quantidadeAtual > 0 ? -1 : 1;
        }
        return (b.criadoEm || '').localeCompare(a.criadoEm || '');
      });

    const totalUn = filtradas.reduce((s, p) => s + (Number(p.quantidadeAtual) || 0), 0);
    const totalCusto = filtradas.reduce((s, p) => s + (Number(p.quantidadeAtual) || 0) * (Number(p.valorPago) || 0), 0);

    $('estoqueResumoFiltro').innerHTML = `
      <span>Mostrando <strong>${filtradas.length}</strong> cadastro(s)</span>
      <span>Total disponível: <strong>${totalUn}</strong> unidade(s)</span>
      <span>Custo em estoque: <strong>${formatMoney(totalCusto)}</strong></span>
    `;

    const container = $('listaEstoque');
    if (filtradas.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">📦</div>
          <h4>Nenhuma peça encontrada</h4>
          <p>Clique em <strong>+ Nova Peça</strong> para cadastrar sua primeira entrada no estoque.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = filtradas
      .map((p) => {
        const esgotado = p.quantidadeAtual <= 0;
        const isKit = Boolean(p.isKit && Array.isArray(p.componentes) && p.componentes.length > 0);
        const notasItem = isKit ? getNotasDoPc(p) : state.notasFiscais.filter((n) => n.pecaId === p.id);
        const tipoBadge = isKit
          ? `<span class="badge badge-purple">🖥️ PC Montado (${p.componentes.length} peça${p.componentes.length > 1 ? 's' : ''})</span>`
          : p.tipo === 'unica'
            ? `<span class="badge badge-blue">Peça única</span>`
            : `<span class="badge ${esgotado ? 'badge-red' : 'badge-teal'}">Qtd: ${p.quantidadeAtual}</span>`;
        const statusUnica =
          (p.tipo === 'unica' || isKit) && esgotado ? `<span class="badge badge-red">Vendido</span>` : '';
        const isExpanded = expandedPcs.has(p.id);

        const componentesHtml =
          isKit && isExpanded
            ? `<div class="pc-components-box">
                <strong>Peças usadas nesta montagem:</strong>
                <ul>
                  ${p.componentes
                    .map(
                      (c) => `
                        <li>
                          <span>${c.quantidade}x ${escapeHtml(c.nome)}${c.codigo ? ' (#' + escapeHtml(c.codigo) + ')' : ''}</span>
                          <strong>${formatMoney(c.subtotal)}</strong>
                        </li>`
                    )
                    .join('')}
                  ${
                    Number(p.custoExtra) > 0
                      ? `<li><span>Custo extra / montagem</span><strong>${formatMoney(p.custoExtra)}</strong></li>`
                      : ''
                  }
                </ul>
              </div>`
            : '';

        return `
          <div class="item-card ${esgotado ? 'esgotado' : ''} ${isKit ? 'pc-montado' : ''}">
            <div class="item-main">
              <div class="item-title-row">
                <span class="item-title">${escapeHtml(p.nome)}</span>
                ${tipoBadge}
                ${statusUnica}
                ${p.categoria ? `<span class="badge badge-neutral">${escapeHtml(p.categoria)}</span>` : ''}
                ${p.codigo ? `<span class="badge badge-neutral">#${escapeHtml(p.codigo)}</span>` : ''}
                ${p.anuncioOlx ? `<a href="${escapeHtml(p.anuncioOlx)}" target="_blank" rel="noopener" class="badge badge-purple badge-link">📣 OLX ↗</a>` : ''}
                ${p.anuncioFb ? `<a href="${escapeHtml(p.anuncioFb)}" target="_blank" rel="noopener" class="badge badge-blue badge-link">📣 Facebook ↗</a>` : ''}
                ${
                  notasItem.length > 0
                    ? `<button type="button" class="badge badge-green badge-link" style="border:none;" data-action="${isKit ? 'notas-pc' : 'ver-nota-peca'}" data-id="${p.id}">🧾 ${isKit ? `${notasItem.length} NF` : `NF (${escapeHtml(notasItem[0].loja)})`}</button>`
                    : ''
                }
              </div>
              <div class="item-meta">
                <span>${isKit ? 'Montado em' : 'Entrada'}: ${formatDateBR(p.dataEntrada)}</span>
                ${
                  !esgotado && p.dataEntrada
                    ? (() => {
                        const dias = Math.max(0, daysBetweenISO(p.dataEntrada));
                        if (dias >= 30) return `<span class="text-warning">⏱️ Parada há ${dias} dias</span>`;
                        if (dias === 0) return `<span>Entrou hoje</span>`;
                        return `<span>Em estoque há ${dias} dia${dias > 1 ? 's' : ''}</span>`;
                      })()
                    : ''
                }
                ${p.serial ? `<span>🔒 S/N: <strong>${escapeHtml(p.serial)}</strong></span>` : ''}
                ${p.fornecedor ? `<span>Fornecedor: ${escapeHtml(p.fornecedor)}</span>` : ''}
                ${p.observacao ? `<span>Obs: ${escapeHtml(p.observacao)}</span>` : ''}
              </div>
            </div>

            <div class="item-numbers">
              <div class="num-block">
                <small>${isKit ? 'Custo Total das Peças' : 'Valor Pago (custo)'}</small>
                <strong>${formatMoney(p.valorPago)}</strong>
              </div>
              ${
                p.valorVendaSugerido
                  ? `<div class="num-block">
                      <small>Venda Sugerida</small>
                      <strong class="text-green">${formatMoney(p.valorVendaSugerido)}</strong>
                    </div>`
                  : ''
              }
              <div class="num-block">
                <small>Total em Estoque</small>
                <strong>${formatMoney((Number(p.quantidadeAtual) || 0) * (Number(p.valorPago) || 0))}</strong>
              </div>
            </div>

            <div class="item-actions">
              ${
                !esgotado
                  ? `<button class="btn btn-sm btn-success" data-action="vender" data-id="${p.id}">💰 Vender</button>
                     <button class="btn btn-sm btn-amber" data-action="trocar" data-id="${p.id}">🔄 Trocar</button>
                     <button class="btn btn-sm btn-outline" data-action="anunciar" data-id="${p.id}">📣 Anunciar</button>`
                  : ''
              }
              ${
                isKit
                  ? `<button class="btn btn-sm btn-outline" data-action="notas-pc" data-id="${p.id}">🧾 Notas (${notasItem.length})</button>`
                  : `<button class="btn btn-sm btn-outline" data-action="${notasItem.length > 0 ? 'ver-nota-peca' : 'add-nota-peca'}" data-id="${p.id}">🧾 NF${notasItem.length > 0 ? ' ✓' : ''}</button>`
              }
              ${
                isKit
                  ? `<button class="btn btn-sm btn-outline" data-action="toggle-pc-parts" data-id="${p.id}">${isExpanded ? 'Ocultar peças' : 'Ver peças'}</button>`
                  : ''
              }
              ${
                isKit && !esgotado
                  ? `<button class="btn btn-sm btn-outline" data-action="editar-pc" data-id="${p.id}">🔧 Alterar peças</button>`
                  : ''
              }
              ${
                isKit && !esgotado
                  ? `<button class="btn btn-sm btn-outline" data-action="desmontar-pc" data-id="${p.id}">Desmontar</button>`
                  : ''
              }
              ${
                !isKit && p.tipo === 'multipla'
                  ? `<button class="btn btn-sm btn-outline" data-action="repor" data-id="${p.id}">+ Repor</button>`
                  : ''
              }
              ${
                !isKit || esgotado
                  ? `<button class="btn btn-sm btn-outline" data-action="editar-peca" data-id="${p.id}">Editar</button>`
                  : ''
              }
              <button class="btn btn-sm btn-danger-soft" data-action="excluir-peca" data-id="${p.id}">Excluir</button>
            </div>
            ${componentesHtml}
          </div>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Aba: Vendas e Saídas
  // -------------------------------------------------------------------------
  function renderVendaCard(v, compact = false) {
    const hasParcelas = Array.isArray(v.parcelas) && v.parcelas.length > 0;
    const { recebido, pendente: valorPendente } = getVendaRecebidoEPendente(v);
    const pendente = !hasParcelas && v.statusPagamento === 'pendente';
    const lucroClass = v.lucro >= 0 ? 'text-green' : 'text-red';
    const isTroca = Boolean(v.isTroca);
    const hoje = todayISO();

    let pgtoBadge = `<span class="badge ${pendente ? 'badge-warning' : 'badge-green'}">${escapeHtml(v.formaPagamento)}${pendente ? ' (A receber)' : ''}</span>`;
    if (hasParcelas) {
      if (valorPendente > 0.009) {
        pgtoBadge = `<span class="badge badge-warning">⏳ Recebeu ${formatMoney(recebido)} • Falta ${formatMoney(valorPendente)}</span>`;
      } else {
        pgtoBadge = `<span class="badge badge-green">✓ Quitado (${formatMoney(recebido)})</span>`;
      }
    } else if (isTroca) {
      if (v.tipoVolta === 'nenhuma' || !Number(v.valorVolta)) {
        pgtoBadge = `<span class="badge badge-neutral">Sem volta</span>`;
      } else if (v.tipoVolta === 'recebo') {
        pgtoBadge = `<span class="badge ${pendente ? 'badge-warning' : 'badge-green'}">Volta: +${formatMoney(v.valorVolta)} (${escapeHtml(v.formaPagamento)}${pendente ? ' • A receber' : ''})</span>`;
      } else if (v.tipoVolta === 'pago') {
        pgtoBadge = `<span class="badge badge-red">Volta paga: -${formatMoney(v.valorVolta)} (${escapeHtml(v.formaPagamento)})</span>`;
      }
    }

    let parcelasHtml = '';
    if (hasParcelas) {
      const entradaNum = Number(v.entradaValor) || 0;
      const linhas = [];
      if (entradaNum > 0) {
        linhas.push(`
          <div class="parcela-item-row paga">
            <div class="parcela-item-info">
              <span class="badge badge-green">✓ Entrada</span>
              <strong>${formatMoney(entradaNum)}</strong>
              <span class="text-muted">• ${escapeHtml(v.entradaFormaPagamento || 'Dinheiro')} em ${formatDateBR(v.dataVenda)}</span>
            </div>
          </div>
        `);
      }
      v.parcelas.forEach((par, idx) => {
        const atrasada = !par.pago && par.dataPrevista && par.dataPrevista < hoje;
        linhas.push(`
          <div class="parcela-item-row ${par.pago ? 'paga' : atrasada ? 'atrasada' : ''}">
            <div class="parcela-item-info">
              <span class="badge ${par.pago ? 'badge-green' : atrasada ? 'badge-red' : 'badge-warning'}">
                ${par.pago ? '✓ Pago' : atrasada ? '⚠️ Atrasada' : '⏳ A receber'}
              </span>
              <strong>${formatMoney(par.valor)}</strong>
              <span class="text-muted">
                ${
                  par.pago
                    ? `• Parcela ${idx + 1} paga em ${formatDateBR(par.dataPagamento)} (${escapeHtml(par.formaPagamento || 'Pix')})`
                    : `• Parcela ${idx + 1} prevista para <strong>${formatDateBR(par.dataPrevista)}</strong>`
                }
              </span>
            </div>
            ${
              !par.pago
                ? `<button class="btn btn-sm btn-success" data-action="receber-parcela" data-id="${v.id}" data-parcela-id="${par.id}">✓ Receber</button>`
                : ''
            }
          </div>
        `);
      });
      parcelasHtml = `<div class="parcelas-status-box">${linhas.join('')}</div>`;
    }

    return `
      <div class="item-card ${isTroca ? 'troca-card' : ''}">
        <div class="item-main">
          <div class="item-title-row">
            ${isTroca ? `<span class="badge badge-warning">🔄 Troca</span>` : ''}
            <span class="item-title">${escapeHtml(v.pecaNome)}</span>
            ${v.isKit ? `<span class="badge badge-purple">🖥️ PC Montado</span>` : ''}
            <span class="badge badge-neutral">${v.quantidade}x</span>
            ${pgtoBadge}
            ${v.pecaCodigo ? `<span class="badge badge-neutral">#${escapeHtml(v.pecaCodigo)}</span>` : ''}
          </div>
          <div class="item-meta">
            <span>Data: ${formatDateBR(v.dataVenda)}</span>
            ${
              isTroca && v.trocaEntradaNome
                ? `<span>Recebeu na troca: <strong>${escapeHtml(v.trocaEntradaNome)}</strong> (${formatMoney(v.trocaEntradaValor)})</span>`
                : ''
            }
            ${v.cliente ? `<span>Cliente: <strong>${escapeHtml(v.cliente)}</strong></span>` : ''}
            ${v.pecaSerial ? `<span>🔒 S/N: <strong>${escapeHtml(v.pecaSerial)}</strong></span>` : ''}
            ${
              Number(v.garantiaDias) > 0 && v.garantiaAte
                ? v.garantiaAte >= hoje
                  ? `<span class="text-green">🛡️ Garantia até ${formatDateBR(v.garantiaAte)} (${v.garantiaDias}d)</span>`
                  : `<span class="text-muted">Garantia vencida em ${formatDateBR(v.garantiaAte)}</span>`
                : ''
            }
            ${v.observacao ? `<span>Obs: ${escapeHtml(v.observacao)}</span>` : ''}
            ${
              Array.isArray(v.componentes) && v.componentes.length > 0
                ? `<span>Peças: ${v.componentes.map((c) => `${c.quantidade}x ${escapeHtml(c.nome)}`).join(', ')}</span>`
                : ''
            }
          </div>
        </div>

        <div class="item-numbers">
          <div class="num-block">
            <small>Custo</small>
            <span>${formatMoney(v.custoTotal)}</span>
          </div>
          <div class="num-block">
            <small>${isTroca ? 'Valor Operação' : 'Valor Venda'}</small>
            <strong>${formatMoney(v.vendaTotal)}</strong>
          </div>
          <div class="num-block">
            <small>Lucro</small>
            <strong class="${lucroClass}">${formatMoney(v.lucro)}</strong>
          </div>
        </div>

        ${
          !compact
            ? `<div class="item-actions">
                <button class="btn btn-sm btn-outline" data-action="recibo" data-id="${v.id}">🧾 Recibo</button>
                ${
                  (() => {
                    const notasVenda = v.isKit
                      ? getNotasDoPc({ id: v.pecaId, componentes: v.componentes || [] })
                      : state.notasFiscais.filter((n) => n.pecaId === v.pecaId);
                    if (v.isKit) {
                      return `<button class="btn btn-sm btn-outline" data-action="notas-venda-pc" data-id="${v.id}">🧾 Notas PC (${notasVenda.length})</button>`;
                    }
                    if (notasVenda.length > 0) {
                      return `<button class="btn btn-sm btn-outline" data-action="ver-nota-peca" data-id="${v.pecaId}">🧾 NF</button>`;
                    }
                    return '';
                  })()
                }
                ${
                  pendente
                    ? `<button class="btn btn-sm btn-success" data-action="receber-venda" data-id="${v.id}">✓ Recebido</button>`
                    : ''
                }
                <button class="btn btn-sm btn-danger-soft" data-action="estornar-venda" data-id="${v.id}">Estornar</button>
              </div>`
            : ''
        }
        ${parcelasHtml}
      </div>
    `;
  }

  function renderVendas() {
    const busca = normalizeText($('buscaVenda').value.trim());
    const periodo = $('filtroPeriodoVenda').value;
    const pgto = $('filtroPgtoVenda').value;

    const filtradas = state.vendas
      .filter((v) => {
        if (!isInPeriod(v.dataVenda, periodo)) return false;
        if (pgto === '__pendentes__') {
          if (getVendaRecebidoEPendente(v).pendente <= 0.009) return false;
        } else if (pgto && v.formaPagamento !== pgto) {
          return false;
        }
        if (busca) {
          const hay = normalizeText(`${v.pecaNome} ${v.pecaCodigo} ${v.trocaEntradaNome || ''} ${v.cliente} ${v.observacao} ${v.formaPagamento}`);
          if (!hay.includes(busca)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.dataVenda || '').localeCompare(a.dataVenda || '') || (b.criadoEm || '').localeCompare(a.criadoEm || ''));

    const totalVenda = filtradas.reduce((s, v) => s + (Number(v.vendaTotal) || 0), 0);
    const totalCusto = filtradas.reduce((s, v) => s + (Number(v.custoTotal) || 0), 0);
    const totalLucro = filtradas.reduce((s, v) => s + (Number(v.lucro) || 0), 0);
    const totalPendente = filtradas.reduce((s, v) => s + getVendaRecebidoEPendente(v).pendente, 0);

    $('vendasResumoFiltro').innerHTML = `
      <span>Vendas: <strong>${filtradas.length}</strong></span>
      <span>Faturamento: <strong>${formatMoney(totalVenda)}</strong></span>
      <span>Custo das peças: <strong>${formatMoney(totalCusto)}</strong></span>
      <span>Lucro líquido: <strong class="${totalLucro >= 0 ? 'text-green' : 'text-red'}">${formatMoney(totalLucro)}</strong></span>
      ${totalPendente > 0 ? `<span>A receber: <strong class="text-warning">${formatMoney(totalPendente)}</strong></span>` : ''}
    `;

    const container = $('listaVendas');
    if (filtradas.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">💰</div>
          <h4>Nenhuma venda encontrada neste filtro</h4>
          <p>Registre uma saída clicando em <strong>Registrar Venda</strong>.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = filtradas.map((v) => renderVendaCard(v, false)).join('');
  }

  // -------------------------------------------------------------------------
  // Aba: Caixa
  // -------------------------------------------------------------------------
  function renderCaixa() {
    const periodo = $('filtroPeriodoCaixa').value;
    const tipo = $('filtroTipoCaixa').value;
    const busca = normalizeText($('buscaCaixa').value.trim());

    const saldoGeral = getSaldoCaixa();
    const saldoEl = $('caixaSaldoTotal');
    saldoEl.textContent = formatMoney(saldoGeral);
    saldoEl.classList.toggle('negative', saldoGeral < 0);

    const noPeriodo = state.caixa.filter((c) => isInPeriod(c.data, periodo));
    const entradas = noPeriodo.filter((c) => c.tipo === 'entrada').reduce((s, c) => s + (Number(c.valor) || 0), 0);
    const saidas = noPeriodo.filter((c) => c.tipo === 'saida').reduce((s, c) => s + (Number(c.valor) || 0), 0);

    $('caixaEntradasPeriodo').textContent = formatMoney(entradas);
    $('caixaSaidasPeriodo').textContent = formatMoney(saidas);

    const filtradas = noPeriodo
      .filter((c) => {
        if (tipo && c.tipo !== tipo) return false;
        if (busca && !normalizeText(`${c.descricao} ${c.formaPagamento}`).includes(busca)) return false;
        return true;
      })
      .sort((a, b) => (b.data || '').localeCompare(a.data || '') || (b.criadoEm || '').localeCompare(a.criadoEm || ''));

    const container = $('listaCaixa');
    if (filtradas.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🏦</div>
          <h4>Nenhuma movimentação de caixa neste período</h4>
          <p>Você pode lançar um saldo inicial clicando em <strong>+ Movimentar Caixa</strong>.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = filtradas
      .map((c) => {
        const isEntrada = c.tipo === 'entrada';
        const origemLabel = { venda: 'Venda', troca: 'Troca de peça', compra: 'Compra de peça', manual: 'Lançamento manual' }[c.origem] || 'Caixa';
        return `
          <div class="item-card">
            <div class="item-main">
              <div class="item-title-row">
                <span class="badge ${isEntrada ? 'badge-green' : 'badge-red'}">${isEntrada ? '↑ Entrada' : '↓ Saída'}</span>
                <span class="item-title">${escapeHtml(c.descricao)}</span>
                <span class="badge badge-neutral">${origemLabel}</span>
              </div>
              <div class="item-meta">
                <span>Data: ${formatDateBR(c.data)}</span>
                ${c.formaPagamento ? `<span>Forma: ${escapeHtml(c.formaPagamento)}</span>` : ''}
              </div>
            </div>

            <div class="item-numbers">
              <div class="num-block">
                <small>Valor</small>
                <strong class="${isEntrada ? 'text-green' : 'text-red'}">${isEntrada ? '+' : '-'} ${formatMoney(c.valor)}</strong>
              </div>
            </div>

            <div class="item-actions">
              ${
                c.origem !== 'venda' && c.origem !== 'troca'
                  ? `<button class="btn btn-sm btn-danger-soft" data-action="excluir-caixa" data-id="${c.id}">Excluir</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Aba: Notas Fiscais
  // -------------------------------------------------------------------------
  function getNotasDoPc(pcObj) {
    if (!pcObj) return [];
    const ids = new Set();
    if (pcObj.id) ids.add(pcObj.id);
    if (Array.isArray(pcObj.componentes)) {
      pcObj.componentes.forEach((c) => {
        if (c.pecaId) ids.add(c.pecaId);
      });
    }
    return state.notasFiscais.filter((n) => n.pecaId && ids.has(n.pecaId));
  }

  function renderNotaLojaOptions() {
    const select = $('filtroLojaNota');
    if (!select) return;
    const current = select.value;
    const lojas = [...new Set(state.notasFiscais.map((n) => (n.loja || '').trim()).filter(Boolean))].sort();
    select.innerHTML =
      `<option value="">Todas as lojas</option>` +
      lojas.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join('');
    if (lojas.includes(current)) select.value = current;
  }

  function renderNotas() {
    const container = $('listaNotas');
    if (!container) return;
    const busca = normalizeText($('buscaNota').value.trim());
    const loja = $('filtroLojaNota').value;
    const tipo = $('filtroTipoNota').value;
    const hoje = todayISO();

    const filtradas = state.notasFiscais
      .filter((n) => {
        if (loja && (n.loja || '') !== loja) return false;
        if (tipo === 'com_arquivo' && !n.arquivoDataUrl && !n.arquivoClienteDataUrl) return false;
        if (tipo === 'garantia_ativa' && !(n.garantiaAte && n.garantiaAte >= hoje)) return false;
        if (busca) {
          const hay = normalizeText(`${n.descricao} ${n.pecaNome} ${n.loja} ${n.numeroNf} ${n.chaveAcesso} ${n.observacao}`);
          if (!hay.includes(busca)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.dataCompra || '').localeCompare(a.dataCompra || '') || (b.criadoEm || '').localeCompare(a.criadoEm || ''));

    const comCopiaCliente = filtradas.filter((n) => Boolean(n.arquivoClienteDataUrl)).length;
    $('notasResumoFiltro').innerHTML = `
      <span>Mostrando <strong>${filtradas.length}</strong> nota(s) fiscal(is)</span>
      <span>Com cópia segura p/ cliente (tarjada): <strong>${comCopiaCliente}</strong></span>
    `;

    if (filtradas.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🧾</div>
          <h4>Nenhuma nota fiscal cadastrada</h4>
          <p>Clique em <strong>+ Nova Nota Fiscal</strong> para guardar PDFs, fotos ou links das peças novas que você comprar.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = filtradas
      .map((n) => {
        const garantiaAtiva = n.garantiaAte && n.garantiaAte >= hoje;
        const temOriginal = Boolean(n.arquivoDataUrl);
        const temCliente = Boolean(n.arquivoClienteDataUrl);
        return `
          <div class="item-card">
            <div class="item-main">
              <div class="item-title-row">
                <span class="item-title">${escapeHtml(n.descricao)}</span>
                <span class="badge badge-purple">${escapeHtml(n.loja || 'Loja')}</span>
                ${temCliente ? `<span class="badge badge-green">🛡️ Cópia p/ Cliente</span>` : ''}
                ${temOriginal ? `<span class="badge badge-blue">📎 ${n.arquivoTipo === 'application/pdf' ? 'PDF' : 'Foto'} Original</span>` : ''}
              </div>
              <div class="item-meta">
                <span>Compra: ${formatDateBR(n.dataCompra)}</span>
                ${n.numeroNf ? `<span>Pedido/NF: <strong>${escapeHtml(n.numeroNf)}</strong></span>` : ''}
                ${
                  Number(n.garantiaMeses) > 0 && n.garantiaAte
                    ? `<span class="${garantiaAtiva ? 'text-green' : 'text-muted'}">🛡️ Garantia fábrica até ${formatDateBR(n.garantiaAte)} (${n.garantiaMeses}m)</span>`
                    : ''
                }
                ${n.observacao ? `<span>Obs: ${escapeHtml(n.observacao)}</span>` : ''}
              </div>
            </div>

            <div class="item-actions">
              ${
                temCliente
                  ? `<button class="btn btn-sm btn-success" data-action="ver-nota-cliente" data-id="${n.id}">🛡️ Cópia Cliente</button>`
                  : ''
              }
              ${
                temOriginal
                  ? `<button class="btn btn-sm btn-primary" data-action="ver-nota" data-id="${n.id}">📄 Original</button>`
                  : ''
              }
              ${
                temOriginal && !temCliente
                  ? `<button class="btn btn-sm btn-amber" data-action="tarjar-nota" data-id="${n.id}">🖍️ Ocultar Dados</button>`
                  : ''
              }
              ${
                n.linkExterno
                  ? `<a href="${escapeHtml(n.linkExterno)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline">🔗 Link</a>`
                  : ''
              }
              <button class="btn btn-sm btn-outline" data-action="editar-nota" data-id="${n.id}">Editar</button>
              <button class="btn btn-sm btn-danger-soft" data-action="excluir-nota" data-id="${n.id}">Excluir</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderConfigForm() {
    $('cfgNomeNegocio').value = state.config.nomeNegocio || '';
    $('cfgEstadoOlx').value = state.config.estadoOlx || 'estado-pe';
    $('cfgGeminiKey').value = state.config.geminiApiKey || '';
  }

  // =========================================================================
  // Modais e Ações
  // =========================================================================
  function openModal(id) {
    $(id).hidden = false;
  }

  function closeModal(id) {
    $(id).hidden = true;
  }

  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    document.querySelectorAll('.nav-item, .bottom-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // --- Modal Peça ---
  function openNovaPecaModal(peca = null) {
    $('formPeca').reset();
    $('pecaId').value = peca ? peca.id : '';
    $('modalPecaTitulo').textContent = peca ? 'Editar Peça' : 'Nova Peça (Entrada)';

    if (peca) {
      $('pecaNome').value = peca.nome || '';
      $('pecaCodigo').value = peca.codigo || '';
      $('pecaCategoria').value = peca.categoria || '';
      $('pecaTipo').value = peca.tipo || 'multipla';
      $('pecaQtd').value = peca.quantidadeAtual ?? 1;
      $('pecaValorPago').value = peca.valorPago ?? '';
      $('pecaValorVendaSugerido').value = peca.valorVendaSugerido ?? '';
      $('pecaFornecedor').value = peca.fornecedor || '';
      $('pecaDataEntrada').value = peca.dataEntrada || todayISO();
      $('pecaSerial').value = peca.serial || '';
      $('pecaObs').value = peca.observacao || '';
      $('boxDescontarCaixaPeca').hidden = true;
    } else {
      $('pecaTipo').value = 'multipla';
      $('pecaQtd').value = 1;
      $('pecaDataEntrada').value = todayISO();
      $('boxDescontarCaixaPeca').hidden = false;
      $('pecaDescontarCaixa').checked = true;
      $('campoFormaPgtoCompra').hidden = false;
    }

    syncPecaTipoFields();
    updatePecaPreview();
    openModal('modalPeca');
    setTimeout(() => $('pecaNome').focus(), 60);
  }

  function syncPecaTipoFields() {
    const isUnica = $('pecaTipo').value === 'unica';
    const isEdit = Boolean($('pecaId').value);
    if (isUnica && !isEdit) {
      $('pecaQtd').value = 1;
      $('pecaQtd').readOnly = true;
    } else {
      $('pecaQtd').readOnly = false;
    }
  }

  function updatePecaPreview() {
    const qtd = Math.max(0, parseInt($('pecaQtd').value, 10) || 0);
    const pago = parseFloat($('pecaValorPago').value) || 0;
    const venda = parseFloat($('pecaValorVendaSugerido').value) || 0;
    const preview = $('calcPreviewPeca');

    if (pago <= 0 && venda <= 0) {
      preview.hidden = true;
      return;
    }

    const totalInvestido = qtd * pago;
    let html = `Investimento total nesta entrada: <strong>${formatMoney(totalInvestido)}</strong>`;
    if (venda > 0) {
      const lucroUn = venda - pago;
      const margem = venda > 0 ? (lucroUn / venda) * 100 : 0;
      html += ` • Lucro estimado por peça: <strong>${formatMoney(lucroUn)}</strong> (${margem.toFixed(0)}%)`;
      preview.classList.toggle('loss', lucroUn < 0);
    } else {
      preview.classList.remove('loss');
    }
    preview.innerHTML = html;
    preview.hidden = false;
  }

  async function handleSalvarPeca(e) {
    e.preventDefault();
    const id = $('pecaId').value;
    const tipo = $('pecaTipo').value;
    const qtd = tipo === 'unica' && !id ? 1 : Math.max(0, parseInt($('pecaQtd').value, 10) || 0);
    const valorPago = Math.max(0, parseFloat($('pecaValorPago').value) || 0);
    const valorVendaRaw = $('pecaValorVendaSugerido').value.trim();
    const valorVendaSugerido = valorVendaRaw !== '' ? Math.max(0, parseFloat(valorVendaRaw) || 0) : null;

    const payload = {
      nome: $('pecaNome').value.trim(),
      codigo: $('pecaCodigo').value.trim(),
      categoria: $('pecaCategoria').value.trim() || 'Geral',
      tipo,
      quantidadeAtual: qtd,
      valorPago,
      valorVendaSugerido,
      fornecedor: $('pecaFornecedor').value.trim(),
      dataEntrada: $('pecaDataEntrada').value || todayISO(),
      serial: $('pecaSerial').value.trim(),
      observacao: $('pecaObs').value.trim()
    };

    if (!payload.nome) return;

    if (id) {
      const idx = state.pecas.findIndex((p) => p.id === id);
      if (idx >= 0) {
        state.pecas[idx] = { ...state.pecas[idx], ...payload };
      }
      showToast('Peça atualizada com sucesso!', 'success');
    } else {
      const novaPeca = {
        id: uid('p'),
        ...payload,
        quantidadeInicial: qtd,
        criadoEm: new Date().toISOString()
      };
      state.pecas.push(novaPeca);

      if ($('pecaDescontarCaixa').checked && qtd * valorPago > 0) {
        state.caixa.push({
          id: uid('c'),
          tipo: 'saida',
          origem: 'compra',
          referenciaId: novaPeca.id,
          descricao: `Compra: ${novaPeca.nome} (${qtd}x)`,
          valor: Number((qtd * valorPago).toFixed(2)),
          formaPagamento: $('pecaFormaPgto').value,
          data: novaPeca.dataEntrada,
          criadoEm: new Date().toISOString()
        });
      }
      showToast('Peça cadastrada no estoque!', 'success');
    }

    closeModal('modalPeca');
    await saveData();
  }

  // --- Modal Gerar Anúncio (OLX & Facebook) + IA Gemini ---
  function getComponentIcon(catOrName) {
    const t = normalizeText(catOrName);
    if (t.includes('processador') || t.includes('ryzen') || t.includes('intel') || t.includes('core i') || t.includes('xeon')) return '⚙️';
    if (t.includes('placa-mae') || t.includes('placa mae') || t.includes('motherboard') || /\b(a320|a520|b450|b550|h310|h410|h510|h610|b660|x570)\b/.test(t)) return '🔌';
    if (t.includes('video') || t.includes('gpu') || /\b(rtx|gtx|rx|radeon|geforce)\b/.test(t)) return '🎮';
    if (t.includes('ram') || t.includes('memoria') || t.includes('ddr')) return '🧠';
    if (t.includes('ssd') || t.includes('nvme') || t.includes('hd') || t.includes('m.2')) return '💾';
    if (t.includes('fonte') || t.includes('psu') || /\b\d{3,4}w\b/.test(t)) return '⚡';
    if (t.includes('gabinete') || t.includes('case')) return '🖥️';
    if (t.includes('cooler') || t.includes('water')) return '❄️';
    return '🔹';
  }

  function detectHardwareProfile(p) {
    const txt = normalizeText(`${p.nome || ''} ${p.categoria || ''}`);
    if (txt.includes('notebook') || txt.includes('laptop') || txt.includes('ultrabook') || txt.includes('macbook')) {
      return {
        tipo: 'notebook',
        emoji: '💻',
        rotulo: 'Notebook',
        gancho: 'Notebook prático, revisado e pronto para uso em estudos, trabalho, faculdade e dia a dia!',
        destaques: [
          'Revisado, limpo e pronto para ligar e usar',
          'Tela, teclado, touchpad, Wi-Fi e entradas USB todos testados',
          'Ótimo custo-benefício para quem precisa de mobilidade e desempenho'
        ],
        tags: ['notebook', 'laptop', 'informatica', 'estudos', 'trabalho', 'computador portatil']
      };
    }
    if (p.isKit || txt.includes('pc gamer') || txt.includes('pc montado') || txt.includes('computador')) {
      return {
        tipo: 'pc',
        emoji: '🖥️',
        rotulo: 'PC Completo',
        gancho: 'Máquina pronta para uso! Excelente desempenho para jogos, estudos, edição e trabalho pesado no dia a dia.',
        destaques: [
          'Montagem organizada com excelente fluxo de ar e temperaturas controladas',
          'Sistema testado em estresse, rodando liso e silencioso',
          'É ligar na tomada e usar sem dor de cabeça'
        ],
        tags: ['pc gamer', 'computador', 'cpu', 'setup gamer', 'informatica']
      };
    }
    if (txt.includes('video') || txt.includes('gpu') || /\b(rtx|gtx|rx|radeon|geforce|gt\s?\d{3})\b/.test(txt)) {
      return {
        tipo: 'gpu',
        emoji: '🎮',
        rotulo: 'Placa de Vídeo',
        gancho: 'Excelente oportunidade para turbinar seu PC nos jogos, edição de vídeo e projetos gráficos!',
        destaques: [
          'Desempenho liso em jogos e aplicações gráficas',
          'Testada em carga máxima (sem artefatos, sem travamentos)',
          'Temperaturas controladas e ventoinhas funcionando perfeitamente'
        ],
        tags: ['placa de video', 'gpu', 'pc gamer', 'geforce', 'radeon', 'upgrade pc']
      };
    }
    if (txt.includes('processador') || /\b(ryzen|intel|core\s?i[3579]|xeon|athlon|pentium|celeron)\b/.test(txt)) {
      return {
        tipo: 'cpu',
        emoji: '⚙️',
        rotulo: 'Processador',
        gancho: 'Ótima opção para dar um salto de velocidade em jogos, multitarefa e programas pesados!',
        destaques: [
          'Funcionamento 100% estável, testado sob estresse',
          'Ótima eficiência térmica e excelente custo-benefício',
          'Contatos/pinos em perfeito estado, pronto para instalar'
        ],
        tags: ['processador', 'cpu', 'ryzen', 'intel', 'upgrade pc', 'pc gamer']
      };
    }
    if (txt.includes('placa-mae') || txt.includes('placa mae') || txt.includes('motherboard') || /\b(a320|a520|b450|b550|b650|h310|h410|h510|h610|b660|b760|x570|z690|am4|am5|lga)\b/.test(txt)) {
      return {
        tipo: 'mobo',
        emoji: '🔌',
        rotulo: 'Placa-mãe',
        gancho: 'Base sólida e confiável para montar ou atualizar o seu computador com tranquilidade!',
        destaques: [
          'Todos os slots de memória, PCI-e, portas USB, rede e áudio 100% testados',
          'Funcionando perfeitamente, sem reparos ocultos',
          'Pronta para receber seu processador e montar o setup'
        ],
        tags: ['placa mae', 'motherboard', 'kit upgrade', 'pc gamer', 'hardware']
      };
    }
    if (txt.includes('ram') || txt.includes('memoria') || /\bddr[345]\b/.test(txt)) {
      return {
        tipo: 'ram',
        emoji: '🧠',
        rotulo: 'Memória RAM',
        gancho: 'Upgrade rápido e imediato para deixar seu PC muito mais ágil em jogos e vários programas abertos!',
        destaques: [
          'Testada e validada sem erros de leitura/escrita',
          'Excelente estabilidade e compatibilidade',
          'Só encaixar na placa-mãe e aproveitar o ganho de velocidade'
        ],
        tags: ['memoria ram', 'ddr4', 'ddr5', 'upgrade pc', 'pc gamer']
      };
    }
    if (txt.includes('ssd') || txt.includes('nvme') || txt.includes('m.2') || txt.includes('hd') || txt.includes('armazenamento')) {
      return {
        tipo: 'storage',
        emoji: '💾',
        rotulo: 'Armazenamento',
        gancho: 'Deixe seu PC ligando em segundos e abra jogos e programas com muito mais rapidez!',
        destaques: [
          'Saúde verificada e 100% funcional, sem setores defeituosos',
          'Excelente velocidade de leitura e gravação',
          'Formatado e pronto para instalar o sistema ou guardar seus jogos'
        ],
        tags: ['ssd', 'nvme', 'hd', 'armazenamento', 'upgrade pc', 'notebook']
      };
    }
    if (txt.includes('fonte') || txt.includes('psu') || /\b(400|450|500|550|600|650|700|750|850|1000)w\b/.test(txt)) {
      return {
        tipo: 'psu',
        emoji: '⚡',
        rotulo: 'Fonte de Alimentação',
        gancho: 'Energia estável e segura para proteger todas as peças do seu computador!',
        destaques: [
          'Testada sob carga, fornecendo tensões estáveis',
          'Cabos e conectores em perfeito estado de conservação',
          'Operação silenciosa e confiável para o seu setup'
        ],
        tags: ['fonte pc', 'fonte gamer', 'psu', '80 plus', 'hardware']
      };
    }
    if (txt.includes('gabinete') || txt.includes('case')) {
      return {
        tipo: 'case',
        emoji: '🖥️',
        rotulo: 'Gabinete',
        gancho: 'Visual moderno e ótimo espaço interno para montar um setup bonito e bem refrigerado!',
        destaques: [
          'Estrutura firme e excelente conservação estética',
          'Ótimo espaço para organização de cabos e refrigeração',
          'Pronto para receber suas peças'
        ],
        tags: ['gabinete gamer', 'case pc', 'setup gamer', 'informatica']
      };
    }
    return {
      tipo: 'geral',
      emoji: '📦',
      rotulo: p.categoria || 'Hardware / Informática',
      gancho: 'Excelente opção para quem busca qualidade, desempenho e ótimo custo-benefício!',
      destaques: [
        'Item revisado e 100% funcional',
        'Ótimo estado de conservação',
        'Pronto para uso imediato'
      ],
      tags: ['informatica', 'pc gamer', 'hardware', 'pecas de pc', 'upgrade']
    };
  }

  function getAdFormOptions() {
    return {
      estilo: $('adEstilo').value || 'chamativo',
      condicao: $('adCondicao').value || 'seminovo',
      teste: $('adOptTeste').checked,
      troca: $('adOptTroca').checked,
      cartao: $('adOptCartao').checked,
      entrega: $('adOptEntrega').checked
    };
  }

  function buildSmartAd(p, opts) {
    const profile = detectHardwareProfile(p);
    const condLabel = {
      seminovo: 'Seminovo / Revisado',
      usado: 'Usado em ótimo estado',
      novo: 'Novo / Lacrado'
    }[opts.condicao] || 'Seminovo';

    const precoTexto = p.valorVendaSugerido && Number(p.valorVendaSugerido) > 0 ? formatMoney(p.valorVendaSugerido) : '';

    // Título otimizado
    let titulo = p.nome;
    if (opts.estilo === 'chamativo') {
      const sufixo = opts.condicao === 'novo' ? 'Novo Lacrado' : opts.troca ? 'Testado | Aceito Troca' : 'Revisado e Testado';
      titulo = `${p.nome} — ${sufixo}`;
    } else if (opts.estilo === 'tecnico') {
      titulo = `${profile.rotulo}: ${p.nome} (${condLabel})`;
    }

    // Pagamentos / facilidades
    const facilidades = [];
    if (opts.teste) facilidades.push('• Pode testar na hora sem compromisso');
    facilidades.push(
      opts.cartao
        ? '• Aceito Pix, dinheiro e parcelo no cartão (consulte taxas)'
        : '• Pagamento via Pix ou dinheiro'
    );
    if (opts.troca) facilidades.push('• Avalio troca por outras peças de PC com volta');
    if (opts.entrega) facilidades.push('• Retirada em mãos ou envio/entrega a combinar');

    const linhas = [];

    if (opts.estilo === 'direto') {
      linhas.push(`${profile.emoji} ${p.nome}`);
      linhas.push(`Estado: ${condLabel}`);
      if (precoTexto) linhas.push(`💰 Valor: ${precoTexto}`);
      if (p.isKit && Array.isArray(p.componentes) && p.componentes.length > 0) {
        linhas.push('');
        linhas.push('Configuração:');
        p.componentes.forEach((c) => {
          linhas.push(`${getComponentIcon(c.categoria || c.nome)} ${c.quantidade}x ${c.nome}`);
        });
      }
      if (p.observacao) {
        linhas.push('');
        linhas.push(`Obs.: ${p.observacao}`);
      }
      linhas.push('');
      linhas.push(...facilidades);
      linhas.push('');
      linhas.push('Interessados, chamar no chat!');
      return { titulo, descricao: linhas.join('\n') };
    }

    // Estilo Chamativo ou Técnico
    linhas.push(`${profile.emoji} ${p.nome.toUpperCase()}`);
    if (precoTexto) {
      linhas.push(`💰 Valor: ${precoTexto}`);
    }
    linhas.push('');
    linhas.push(profile.gancho);

    if (p.isKit && Array.isArray(p.componentes) && p.componentes.length > 0) {
      linhas.push('');
      linhas.push('📋 CONFIGURAÇÃO COMPLETA:');
      p.componentes.forEach((c) => {
        linhas.push(`${getComponentIcon(c.categoria || c.nome)} ${c.quantidade}x ${c.nome}`);
      });
    }

    linhas.push('');
    linhas.push(opts.estilo === 'tecnico' ? '🔧 DETALHES E TESTES:' : '✅ DESTAQUES:');
    linhas.push(`• Estado: ${condLabel}`);
    if (p.categoria && !p.isKit) {
      linhas.push(`• Categoria: ${p.categoria}`);
    }
    profile.destaques.forEach((d) => linhas.push(`• ${d}`));
    if (p.observacao) {
      linhas.push(`• Observação: ${p.observacao}`);
    }

    linhas.push('');
    linhas.push('💳 CONDIÇÕES DE COMPRA:');
    linhas.push(...facilidades);

    linhas.push('');
    linhas.push('📲 Chame no chat para tirar dúvidas, pedir fotos/vídeos dele funcionando ou combinar a retirada!');

    const extraTags = [p.nome, p.categoria, ...profile.tags].filter(Boolean);
    const uniqueTags = [...new Set(extraTags.map((t) => String(t).toLowerCase()))].slice(0, 7);
    linhas.push('');
    linhas.push(`🔎 Tags: ${uniqueTags.join(', ')}`);

    return { titulo, descricao: linhas.join('\n') };
  }

  function refreshSmartAdPreview() {
    const id = $('adPecaId').value;
    const peca = state.pecas.find((p) => p.id === id);
    if (!peca) return;
    const { titulo, descricao } = buildSmartAd(peca, getAdFormOptions());
    $('adTitulo').value = titulo;
    $('adDescricao').value = descricao;
  }

  async function handleGerarAdComIA() {
    const apiKey = (state.config.geminiApiKey || '').trim();
    if (!apiKey) {
      showToast('Configure sua chave gratuita do Google Gemini em Relatórios e Celular → Configurações para usar a IA.', 'error');
      return;
    }

    const id = $('adPecaId').value;
    const peca = state.pecas.find((p) => p.id === id);
    if (!peca) return;

    const btn = $('btnGerarAdIA');
    btn.disabled = true;
    btn.textContent = '✨ Gerando com IA...';

    try {
      const opts = getAdFormOptions();
      const componentesTxt =
        peca.isKit && Array.isArray(peca.componentes) && peca.componentes.length > 0
          ? peca.componentes.map((c) => `${c.quantidade}x ${c.nome}`).join(', ')
          : 'Peça avulsa';

      const prompt = [
        'Você é um especialista em vendas de hardware e PCs na OLX Brasil e Facebook Marketplace.',
        'Crie um anúncio vendedor, natural, persuasivo e bem formatado em Português do Brasil com emojis moderados.',
        'Inclua informações técnicas reais e úteis sobre esse modelo de hardware (ex: desempenho em jogos/uso, benefícios reais) sem inventar defeitos nem garantias falsas.',
        `Produto: ${peca.nome}`,
        `Categoria: ${peca.categoria || 'Informática'}`,
        `Tipo: ${peca.isKit ? 'PC Montado completo' : 'Peça individual'}`,
        `Componentes: ${componentesTxt}`,
        `Preço de venda: ${peca.valorVendaSugerido ? formatMoney(peca.valorVendaSugerido) : 'A combinar'}`,
        `Condição: ${opts.condicao}`,
        `Estilo desejado: ${opts.estilo}`,
        `Observações do vendedor: ${peca.observacao || 'Nenhuma'}`,
        `Facilidades: ${[
          opts.teste ? 'Pode testar na hora' : '',
          opts.troca ? 'Aceita troca com volta' : '',
          opts.cartao ? 'Parcela no cartão' : 'Pix/dinheiro',
          opts.entrega ? 'Retirada ou entrega a combinar' : ''
        ].filter(Boolean).join('; ')}`,
        'Responda APENAS um JSON válido neste formato exato (sem markdown): {"titulo":"...","descricao":"..."}'
      ].join('\n');

      const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-3-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'];
      let data = null;
      let lastError = 'Erro ao conectar à API do Gemini.';

      for (const model of modelsToTry) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.7 }
            })
          }
        );

        if (res.ok) {
          data = await res.json();
          break;
        }
        const errData = await res.json().catch(() => ({}));
        lastError = errData?.error?.message || `Erro HTTP ${res.status}`;
        if (res.status !== 404 && res.status !== 400) break;
      }

      if (!data) {
        throw new Error(lastError);
      }
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(cleaned);

      if (parsed.titulo) $('adTitulo').value = parsed.titulo;
      if (parsed.descricao) $('adDescricao').value = parsed.descricao;
      showToast('✨ Anúncio gerado com IA com sucesso!', 'success');
    } catch (err) {
      showToast('Não foi possível gerar com IA: ' + (err.message || 'verifique sua chave API'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ Gerar com IA (Gemini)';
    }
  }

  function openAnuncioModal(pecaId) {
    const peca = state.pecas.find((p) => p.id === pecaId);
    if (!peca) return;

    $('adPecaId').value = peca.id;
    $('adEstilo').value = 'chamativo';
    $('adCondicao').value = 'seminovo';
    $('adOptTeste').checked = true;
    $('adOptTroca').checked = true;
    $('adOptCartao').checked = true;
    $('adOptEntrega').checked = true;
    $('adLinkOlx').value = peca.anuncioOlx || '';
    $('adLinkFb').value = peca.anuncioFb || '';
    refreshSmartAdPreview();
    openModal('modalAnuncio');
  }

  async function handleSalvarAnuncio(e) {
    e.preventDefault();
    const id = $('adPecaId').value;
    const peca = state.pecas.find((p) => p.id === id);
    if (!peca) return;

    peca.anuncioOlx = $('adLinkOlx').value.trim();
    peca.anuncioFb = $('adLinkFb').value.trim();
    closeModal('modalAnuncio');
    showToast('Links de anúncio salvos!', 'success');
    await saveData();
  }

  // --- Modal Comprar PC Completo (com Pesquisa de Preço & Rateio) ---
  const COMPRA_PC_DEFAULTS = [
    'Processador',
    'Placa-mãe',
    'Memória RAM',
    'Placa de Vídeo',
    'SSD / HD',
    'Fonte',
    'Gabinete'
  ];

  function openComprarPcModal() {
    $('formComprarPc').reset();
    $('compraPcData').value = todayISO();
    $('compraPcModo').value = 'desmembrado';
    $('compraPcDescontarCaixa').checked = true;
    $('campoCompraPcFormaPgto').hidden = false;
    $('compraPcList').innerHTML = '';

    COMPRA_PC_DEFAULTS.forEach((cat) => addCompraPcRow(cat, '', ''));
    recalcCompraPc();
    openModal('modalComprarPc');
    setTimeout(() => $('compraPcNome').focus(), 60);
  }

  function addCompraPcRow(categoria = '', nome = '', revenda = '') {
    const list = $('compraPcList');
    const row = document.createElement('div');
    row.className = 'compra-pc-row';
    row.innerHTML = `
      <div class="compra-pc-row-top">
        <input type="text" class="input cpc-nome" placeholder="Modelo da peça (ex: ${escapeHtml(categoria || 'GTX 1660')})" value="${escapeHtml(nome)}">
        <input type="text" class="input cpc-cat" list="categoriasSugestoes" placeholder="Categoria" value="${escapeHtml(categoria)}">
        <input type="number" class="input cpc-revenda" min="0" step="0.01" placeholder="Revenda (R$)" value="${revenda !== '' ? Number(revenda).toFixed(2) : ''}">
        <button type="button" class="btn btn-sm btn-danger-soft cpc-rem" title="Remover peça">✕</button>
      </div>
      <div class="compra-pc-row-bottom">
        <div class="search-pills">
          <span>Pesquisar preço:</span>
          <button type="button" class="btn btn-xs btn-outline cpc-search" data-site="olx">🔍 OLX</button>
          <button type="button" class="btn btn-xs btn-outline cpc-search" data-site="fb">🔍 Facebook</button>
          <button type="button" class="btn btn-xs btn-outline cpc-search" data-site="ml">🔍 Mercado Livre</button>
        </div>
        <span class="cpc-rateio">Custo rateado: <strong>R$ 0,00</strong></span>
      </div>
    `;
    list.appendChild(row);
    recalcCompraPc();
  }

  function getCompraPcCalculatedRows() {
    const totalPago = Math.max(0, parseFloat($('compraPcValorTotal').value) || 0);
    const domRows = [...$('compraPcList').querySelectorAll('.compra-pc-row')];
    const items = domRows.map((row) => ({
      row,
      nome: row.querySelector('.cpc-nome').value.trim(),
      categoria: row.querySelector('.cpc-cat').value.trim() || 'Geral',
      revenda: Math.max(0, parseFloat(row.querySelector('.cpc-revenda').value) || 0),
      custoRateado: 0
    }));

    const validos = items.filter((i) => i.nome !== '');
    const somaRevenda = validos.reduce((s, i) => s + i.revenda, 0);

    if (validos.length > 0 && totalPago > 0) {
      let acumulado = 0;
      validos.forEach((item, idx) => {
        if (idx === validos.length - 1) {
          item.custoRateado = Number(Math.max(0, totalPago - acumulado).toFixed(2));
        } else {
          const peso = somaRevenda > 0 ? item.revenda / somaRevenda : 1 / validos.length;
          item.custoRateado = Number((totalPago * peso).toFixed(2));
          acumulado += item.custoRateado;
        }
      });
    }

    return { items, validos, totalPago, somaRevenda };
  }

  function recalcCompraPc() {
    const { items, validos, totalPago, somaRevenda } = getCompraPcCalculatedRows();

    items.forEach((item) => {
      const el = item.row.querySelector('.cpc-rateio');
      if (!item.nome) {
        el.innerHTML = 'Preencha o nome da peça para incluir no rateio';
        return;
      }
      if (item.revenda > 0) {
        const lucroItem = item.revenda - item.custoRateado;
        el.innerHTML = `Custo rateado: <strong>${formatMoney(item.custoRateado)}</strong> • Lucro est.: <strong class="${lucroItem >= 0 ? 'text-green' : 'text-red'}">${formatMoney(lucroItem)}</strong>`;
      } else {
        el.innerHTML = `Custo rateado: <strong>${formatMoney(item.custoRateado)}</strong> <small>(digite revenda p/ rateio proporcional)</small>`;
      }
    });

    const preview = $('calcPreviewCompraPc');
    if (validos.length === 0) {
      preview.classList.remove('loss');
      preview.innerHTML = 'Preencha o nome de pelo menos 1 peça que veio no PC para calcular o rateio de custos.';
      return;
    }

    if (somaRevenda > 0) {
      const lucroEst = somaRevenda - totalPago;
      const margem = (lucroEst / somaRevenda) * 100;
      preview.classList.toggle('loss', lucroEst < 0);
      preview.innerHTML = `
        <strong>${validos.length} peça(s)</strong> • Pago no PC: <strong>${formatMoney(totalPago)}</strong> • Soma revenda estimada: <strong>${formatMoney(somaRevenda)}</strong><br>
        Lucro estimado: <strong>${formatMoney(lucroEst)}</strong> (${margem.toFixed(1).replace('.', ',')}% de margem)
      `;
    } else {
      preview.classList.remove('loss');
      preview.innerHTML = `
        <strong>${validos.length} peça(s)</strong> • Pago no PC: <strong>${formatMoney(totalPago)}</strong> • Rateio igual: <strong>${formatMoney(totalPago / validos.length)}</strong>/peça (preencha os preços de revenda acima para rateio proporcional).
      `;
    }
  }

  async function handleSalvarCompraPc(e) {
    e.preventDefault();
    const pcNome = $('compraPcNome').value.trim();
    if (!pcNome) return;

    const { validos, totalPago, somaRevenda } = getCompraPcCalculatedRows();
    if (validos.length === 0) {
      showToast('Preencha o nome de pelo menos 1 peça que veio nesse PC.', 'error');
      return;
    }

    const modo = $('compraPcModo').value;
    const dataCompra = $('compraPcData').value || todayISO();
    const fornecedor = $('compraPcFornecedor').value.trim() || `Compra PC: ${pcNome}`;
    const obs = $('compraPcObs').value.trim();
    const compraRefId = uid('cp');

    if (modo === 'montado') {
      const componentes = validos.map((item) => ({
        pecaId: uid('p'),
        nome: item.nome,
        codigo: '',
        categoria: item.categoria,
        tipoOriginal: 'unica',
        quantidade: 1,
        valorPagoUnitario: item.custoRateado,
        valorVendaSugerido: item.revenda > 0 ? Number(item.revenda.toFixed(2)) : null,
        subtotal: item.custoRateado
      }));

      state.pecas.push({
        id: compraRefId,
        isKit: true,
        nome: pcNome,
        codigo: '',
        categoria: 'PC Montado',
        tipo: 'unica',
        quantidadeInicial: 1,
        quantidadeAtual: 1,
        valorPago: Number(totalPago.toFixed(2)),
        custoExtra: 0,
        valorVendaSugerido: somaRevenda > 0 ? Number(somaRevenda.toFixed(2)) : null,
        fornecedor,
        dataEntrada: dataCompra,
        observacao: obs,
        componentes,
        criadoEm: new Date().toISOString()
      });
      expandedPcs.add(compraRefId);
    } else {
      validos.forEach((item) => {
        state.pecas.push({
          id: uid('p'),
          nome: item.nome,
          codigo: '',
          categoria: item.categoria,
          tipo: 'unica',
          quantidadeInicial: 1,
          quantidadeAtual: 1,
          valorPago: item.custoRateado,
          valorVendaSugerido: item.revenda > 0 ? Number(item.revenda.toFixed(2)) : null,
          fornecedor,
          dataEntrada: dataCompra,
          observacao: obs ? `Oriundo de ${pcNome}. ${obs}` : `Oriundo de ${pcNome}`,
          criadoEm: new Date().toISOString()
        });
      });
    }

    if ($('compraPcDescontarCaixa').checked && totalPago > 0) {
      state.caixa.push({
        id: uid('c'),
        tipo: 'saida',
        origem: 'compra',
        referenciaId: compraRefId,
        descricao: `Compra PC completo: ${pcNome} (${validos.length} peças)`,
        valor: Number(totalPago.toFixed(2)),
        formaPagamento: $('compraPcFormaPgto').value,
        data: dataCompra,
        criadoEm: new Date().toISOString()
      });
    }

    closeModal('modalComprarPc');
    showToast(
      modo === 'montado'
        ? `PC "${pcNome}" cadastrado com ${validos.length} peças rateadas!`
        : `${validos.length} peças do PC "${pcNome}" adicionadas ao estoque com custo rateado!`,
      'success'
    );
    await saveData();
    switchTab('estoque');
  }

  // --- Modal Montar / Editar PC ---
  function buildPcPickerPool(editingPc = null) {
    const map = new Map();

    // Peças que já estão neste PC (se estiver editando)
    if (editingPc && Array.isArray(editingPc.componentes)) {
      editingPc.componentes.forEach((c) => {
        const original = state.pecas.find((p) => p.id === c.pecaId);
        const estoqueLivre = original ? Number(original.quantidadeAtual) || 0 : 0;
        const qtdNoPc = Number(c.quantidade) || 1;
        map.set(c.pecaId, {
          id: c.pecaId,
          nome: original ? original.nome : c.nome,
          codigo: original ? original.codigo || '' : c.codigo || '',
          categoria: original ? original.categoria || 'Geral' : c.categoria || 'Geral',
          fornecedor: original ? original.fornecedor || '' : '',
          observacao: original ? original.observacao || '' : '',
          tipoOriginal: original ? original.tipo || 'multipla' : c.tipoOriginal || 'multipla',
          valorPago: original ? Number(original.valorPago) || 0 : Number(c.valorPagoUnitario) || 0,
          qtdNoPc,
          estoqueLivre,
          maxQtd: estoqueLivre + qtdNoPc
        });
      });
    }

    // Demais peças disponíveis no estoque
    state.pecas
      .filter((p) => !p.isKit && (Number(p.quantidadeAtual) || 0) > 0)
      .forEach((p) => {
        if (!map.has(p.id)) {
          const livre = Number(p.quantidadeAtual) || 0;
          map.set(p.id, {
            id: p.id,
            nome: p.nome,
            codigo: p.codigo || '',
            categoria: p.categoria || 'Geral',
            fornecedor: p.fornecedor || '',
            observacao: p.observacao || '',
            tipoOriginal: p.tipo || 'multipla',
            valorPago: Number(p.valorPago) || 0,
            qtdNoPc: 0,
            estoqueLivre: livre,
            maxQtd: livre
          });
        }
      });

    return [...map.values()].sort((a, b) => {
      if ((a.qtdNoPc > 0) !== (b.qtdNoPc > 0)) return a.qtdNoPc > 0 ? -1 : 1;
      return a.nome.localeCompare(b.nome, 'pt-BR');
    });
  }

  function openMontarPcModal(editingPc = null) {
    pcPickerPool = buildPcPickerPool(editingPc);
    if (pcPickerPool.length === 0) {
      showToast('Você precisa ter pelo menos 1 peça disponível no estoque para montar um PC.', 'error');
      return;
    }

    $('formMontarPc').reset();
    selectedPcParts = new Map();

    if (editingPc) {
      $('pcEditId').value = editingPc.id;
      $('modalMontarPcTitulo').textContent = '🔧 Alterar Peças / Editar PC';
      $('btnSalvarMontarPc').textContent = 'Salvar Alterações';
      $('pcNome').value = editingPc.nome || '';
      $('pcCodigo').value = editingPc.codigo || '';
      $('pcCategoria').value = editingPc.categoria || 'PC Montado';
      $('pcCustoExtra').value = editingPc.custoExtra ?? 0;
      $('pcValorVendaSugerido').value = editingPc.valorVendaSugerido ?? '';
      $('pcDataMontagem').value = editingPc.dataEntrada || todayISO();
      $('pcObs').value = editingPc.observacao || '';
      (editingPc.componentes || []).forEach((c) => {
        selectedPcParts.set(c.pecaId, Number(c.quantidade) || 1);
      });
    } else {
      $('pcEditId').value = '';
      $('modalMontarPcTitulo').textContent = '🖥️ Montar PC com Peças do Estoque';
      $('btnSalvarMontarPc').textContent = '🖥️ Confirmar Montagem';
      $('pcCategoria').value = 'PC Montado';
      $('pcCustoExtra').value = '0';
      $('pcDataMontagem').value = todayISO();
    }

    renderPcPickerList();
    updateMontarPcPreview();
    openModal('modalMontarPc');
    setTimeout(() => $('pcNome').focus(), 60);
  }

  function renderPcPickerList() {
    const busca = normalizeText($('pcBuscaPeca').value.trim());
    const filtrados = pcPickerPool.filter((p) => {
      if (!busca) return true;
      const hay = normalizeText(`${p.nome} ${p.codigo} ${p.categoria} ${p.fornecedor} ${p.observacao}`);
      return hay.includes(busca);
    });

    const container = $('pcPickerList');
    if (filtrados.length === 0) {
      container.innerHTML = `<p class="text-muted" style="padding:10px;text-align:center;">Nenhuma peça encontrada com esse filtro.</p>`;
      return;
    }

    container.innerHTML = filtrados
      .map((p) => {
        const isSel = selectedPcParts.has(p.id);
        const selQtd = selectedPcParts.get(p.id) || 1;
        const statusInfo =
          p.qtdNoPc > 0
            ? `No PC: ${p.qtdNoPc}${p.estoqueLivre > 0 ? ` (+${p.estoqueLivre} livre)` : ''}`
            : `Disp: ${p.estoqueLivre}`;
        return `
          <div class="pc-picker-row ${isSel ? 'selected' : ''}" data-picker-row="${p.id}">
            <label class="pc-picker-check">
              <input type="checkbox" data-pc-check="${p.id}" ${isSel ? 'checked' : ''}>
              <div class="pc-picker-info">
                <strong>${escapeHtml(p.nome)}</strong>
                <small>${escapeHtml(p.categoria)} • ${statusInfo} • Custo: ${formatMoney(p.valorPago)}</small>
              </div>
            </label>
            ${
              p.maxQtd > 1
                ? `<input type="number" class="input pc-picker-qty" data-pc-qty="${p.id}" min="1" max="${p.maxQtd}" value="${selQtd}" ${isSel ? '' : 'disabled'} title="Quantidade">`
                : `<span class="badge badge-neutral">1x</span>`
            }
          </div>
        `;
      })
      .join('');
  }

  function updateMontarPcPreview() {
    const preview = $('calcPreviewMontarPc');
    const custoExtra = Math.max(0, parseFloat($('pcCustoExtra').value) || 0);
    const vendaSug = parseFloat($('pcValorVendaSugerido').value) || 0;

    let totalPecas = 0;
    let custoPecas = 0;
    selectedPcParts.forEach((qtd, id) => {
      const p = pcPickerPool.find((item) => item.id === id);
      if (!p) return;
      totalPecas += qtd;
      custoPecas += qtd * (Number(p.valorPago) || 0);
    });

    if (selectedPcParts.size === 0) {
      preview.classList.remove('loss');
      preview.innerHTML = 'Selecione pelo menos 1 peça acima para somar o custo total do PC.';
      return;
    }

    const custoTotal = custoPecas + custoExtra;
    let html = `${selectedPcParts.size} item(ns) (${totalPecas} un.) • Custo total do PC: <strong>${formatMoney(custoTotal)}</strong>`;
    if (vendaSug > 0) {
      const lucro = vendaSug - custoTotal;
      const margem = (lucro / vendaSug) * 100;
      html += ` • Lucro estimado: <strong>${formatMoney(lucro)}</strong> (${margem.toFixed(1).replace('.', ',')}%)`;
      preview.classList.toggle('loss', lucro < 0);
    } else {
      preview.classList.remove('loss');
    }
    preview.innerHTML = html;
  }

  async function handleSalvarMontarPc(e) {
    e.preventDefault();
    const editId = $('pcEditId').value;
    const nome = $('pcNome').value.trim();
    if (!nome) return;

    if (selectedPcParts.size === 0) {
      showToast('Selecione pelo menos 1 peça do estoque para o PC.', 'error');
      return;
    }

    const componentes = [];
    for (const [id, qtd] of selectedPcParts.entries()) {
      const item = pcPickerPool.find((x) => x.id === id);
      if (!item || qtd > item.maxQtd) {
        showToast(`Estoque insuficiente para "${item ? item.nome : 'peça selecionada'}".`, 'error');
        return;
      }
      const valorUnit = Number(item.valorPago) || 0;
      componentes.push({
        pecaId: item.id,
        nome: item.nome,
        codigo: item.codigo || '',
        categoria: item.categoria || 'Geral',
        tipoOriginal: item.tipoOriginal || 'multipla',
        quantidade: qtd,
        valorPagoUnitario: valorUnit,
        subtotal: Number((qtd * valorUnit).toFixed(2))
      });
    }

    const custoExtra = Math.max(0, parseFloat($('pcCustoExtra').value) || 0);
    const custoPecas = componentes.reduce((s, c) => s + c.subtotal, 0);
    const custoTotal = Number((custoPecas + custoExtra).toFixed(2));
    const vendaRaw = $('pcValorVendaSugerido').value.trim();
    const valorVendaSugerido = vendaRaw !== '' ? Math.max(0, parseFloat(vendaRaw) || 0) : null;
    const dataMontagem = $('pcDataMontagem').value || todayISO();

    if (editId) {
      const pc = state.pecas.find((p) => p.id === editId && p.isKit);
      if (!pc) return;

      // Calcula diferenca de cada peca entre montagem antiga e nova
      const oldMap = new Map();
      (pc.componentes || []).forEach((c) => oldMap.set(c.pecaId, c));
      const newMap = new Map();
      componentes.forEach((c) => newMap.set(c.pecaId, c));
      const allIds = new Set([...oldMap.keys(), ...newMap.keys()]);

      allIds.forEach((pid) => {
        const oldComp = oldMap.get(pid);
        const newComp = newMap.get(pid);
        const oldQtd = oldComp ? Number(oldComp.quantidade) || 0 : 0;
        const newQtd = newComp ? Number(newComp.quantidade) || 0 : 0;
        const delta = newQtd - oldQtd; // >0 tira do estoque; <0 devolve ao estoque
        if (delta === 0) return;

        const original = state.pecas.find((p) => p.id === pid);
        if (original) {
          original.quantidadeAtual = Math.max(0, (Number(original.quantidadeAtual) || 0) - delta);
        } else if (delta < 0 && oldComp) {
          // Peça original tinha sido excluída do estoque; recria com a quantidade devolvida
          const devolvida = -delta;
          state.pecas.push({
            id: uid('p'),
            nome: oldComp.nome,
            codigo: oldComp.codigo || '',
            categoria: oldComp.categoria || 'Geral',
            tipo: oldComp.tipoOriginal || 'multipla',
            quantidadeInicial: devolvida,
            quantidadeAtual: devolvida,
            valorPago: oldComp.valorPagoUnitario,
            valorVendaSugerido: null,
            fornecedor: `Retirado de ${nome}`,
            dataEntrada: todayISO(),
            observacao: '',
            criadoEm: new Date().toISOString()
          });
        }
      });

      pc.nome = nome;
      pc.codigo = $('pcCodigo').value.trim();
      pc.categoria = $('pcCategoria').value.trim() || 'PC Montado';
      pc.valorPago = custoTotal;
      pc.custoExtra = custoExtra;
      pc.valorVendaSugerido = valorVendaSugerido;
      pc.dataEntrada = dataMontagem;
      pc.observacao = $('pcObs').value.trim();
      pc.componentes = componentes;
      expandedPcs.add(pc.id);

      closeModal('modalMontarPc');
      showToast(`PC "${nome}" atualizado! Novo custo total: ${formatMoney(custoTotal)}`, 'success');
      await saveData();
      return;
    }

    // Nova montagem: dá baixa nas peças usadas
    componentes.forEach((c) => {
      const p = state.pecas.find((item) => item.id === c.pecaId);
      if (p) {
        p.quantidadeAtual = Math.max(0, (Number(p.quantidadeAtual) || 0) - c.quantidade);
      }
    });

    const novoPc = {
      id: uid('pc'),
      isKit: true,
      nome,
      codigo: $('pcCodigo').value.trim(),
      categoria: $('pcCategoria').value.trim() || 'PC Montado',
      tipo: 'unica',
      quantidadeInicial: 1,
      quantidadeAtual: 1,
      valorPago: custoTotal,
      custoExtra,
      valorVendaSugerido,
      fornecedor: 'Montagem própria',
      dataEntrada: dataMontagem,
      observacao: $('pcObs').value.trim(),
      componentes,
      criadoEm: new Date().toISOString()
    };

    state.pecas.push(novoPc);
    expandedPcs.add(novoPc.id);

    closeModal('modalMontarPc');
    showToast(`PC "${nome}" montado! Custo total: ${formatMoney(custoTotal)}`, 'success');
    await saveData();
    switchTab('estoque');
  }

  // --- Modal Repor Estoque ---
  function openReporModal(pecaId) {
    const peca = state.pecas.find((p) => p.id === pecaId);
    if (!peca) return;
    $('formRepor').reset();
    $('reporPecaId').value = peca.id;
    $('reporPecaNome').textContent = `${peca.nome} (Atual: ${peca.quantidadeAtual} un.)`;
    $('reporQtd').value = 1;
    $('reporValorPago').value = peca.valorPago;
    $('reporData').value = todayISO();
    $('reporDescontarCaixa').checked = true;
    $('campoReporFormaPgto').hidden = false;
    openModal('modalRepor');
  }

  async function handleReporEstoque(e) {
    e.preventDefault();
    const id = $('reporPecaId').value;
    const peca = state.pecas.find((p) => p.id === id);
    if (!peca) return;

    const qtdAdd = Math.max(1, parseInt($('reporQtd').value, 10) || 1);
    const valorUnit = Math.max(0, parseFloat($('reporValorPago').value) || 0);
    const data = $('reporData').value || todayISO();

    // Custo médio ponderado se já houver estoque
    const atualQtd = Number(peca.quantidadeAtual) || 0;
    const atualCusto = Number(peca.valorPago) || 0;
    const novoTotalQtd = atualQtd + qtdAdd;
    const novoCustoMedio = novoTotalQtd > 0 ? (atualQtd * atualCusto + qtdAdd * valorUnit) / novoTotalQtd : valorUnit;

    peca.quantidadeAtual = novoTotalQtd;
    peca.valorPago = Number(novoCustoMedio.toFixed(2));

    if ($('reporDescontarCaixa').checked && qtdAdd * valorUnit > 0) {
      state.caixa.push({
        id: uid('c'),
        tipo: 'saida',
        origem: 'compra',
        referenciaId: peca.id,
        descricao: `Reposição: ${peca.nome} (+${qtdAdd}x)`,
        valor: Number((qtdAdd * valorUnit).toFixed(2)),
        formaPagamento: $('reporFormaPgto').value,
        data,
        criadoEm: new Date().toISOString()
      });
    }

    closeModal('modalRepor');
    showToast(`+${qtdAdd} unidade(s) adicionada(s) ao estoque!`, 'success');
    await saveData();
  }

  // --- Modal Venda ---
  function openNovaVendaModal(preselectedPecaId = null) {
    const disponiveis = state.pecas.filter((p) => (Number(p.quantidadeAtual) || 0) > 0);
    if (disponiveis.length === 0) {
      showToast('Cadastre pelo menos uma peça disponível antes de vender.', 'error');
      openNovaPecaModal();
      return;
    }

    $('formVenda').reset();
    const select = $('vendaPecaId');
    select.innerHTML = disponiveis
      .map((p) => {
        const tag = p.isKit ? '🖥️ PC Montado' : p.tipo === 'unica' ? 'Peça única' : `${p.quantidadeAtual} un.`;
        const cod = p.codigo ? ` [#${p.codigo}]` : '';
        return `<option value="${p.id}">${escapeHtml(p.nome)}${escapeHtml(cod)} (${tag} • Custo: ${formatMoney(p.valorPago)})</option>`;
      })
      .join('');

    if (preselectedPecaId && disponiveis.some((p) => p.id === preselectedPecaId)) {
      select.value = preselectedPecaId;
    }

    $('vendaData').value = todayISO();
    $('vendaParcelasList').innerHTML = '';
    $('vendaParcelasBox').hidden = true;
    $('vendaEntradaValor').value = '0';
    onVendaPecaChange();
    openModal('modalVenda');
  }

  function getVendaTotalAtual() {
    const qtd = Math.max(1, parseInt($('vendaQtd').value, 10) || 1);
    const unit = Math.max(0, parseFloat($('vendaValorUnit').value) || 0);
    return Number((qtd * unit).toFixed(2));
  }

  function addParcelaEditorRow(valor = '', dataPrevista = '') {
    const list = $('vendaParcelasList');
    const row = document.createElement('div');
    row.className = 'parcela-edit-row';
    const count = list.querySelectorAll('.parcela-edit-row').length;
    const defaultDate = dataPrevista || addDaysISO($('vendaData').value || todayISO(), 15 * (count + 1));
    row.innerHTML = `
      <input type="number" class="input parcela-val" min="0.01" step="0.01" placeholder="Valor (R$)" value="${valor !== '' ? Number(valor).toFixed(2) : ''}" required>
      <input type="date" class="input parcela-dt" value="${defaultDate}" required>
      <button type="button" class="btn btn-sm btn-danger-soft btn-rem-parcela" title="Remover data">✕</button>
    `;
    list.appendChild(row);
    updateVendaParcelasResumo();
  }

  function readParcelasEditor() {
    const rows = [...$('vendaParcelasList').querySelectorAll('.parcela-edit-row')];
    return rows.map((row) => ({
      valor: Math.max(0, parseFloat(row.querySelector('.parcela-val').value) || 0),
      dataPrevista: row.querySelector('.parcela-dt').value || todayISO()
    }));
  }

  function syncVendaParcelasUI() {
    const isParcelado = $('vendaFormaPgto').value === 'Parcelado / Combinado';
    $('vendaParcelasBox').hidden = !isParcelado;
    const list = $('vendaParcelasList');
    if (!isParcelado) {
      list.innerHTML = '';
      return;
    }
    if (list.querySelectorAll('.parcela-edit-row').length === 0) {
      const total = getVendaTotalAtual();
      const entrada = Math.max(0, parseFloat($('vendaEntradaValor').value) || 0);
      const restante = Math.max(0, Number((total - entrada).toFixed(2)));
      addParcelaEditorRow(restante > 0 ? restante : '', addDaysISO($('vendaData').value || todayISO(), 30));
    }
    updateVendaParcelasResumo();
  }

  function autoAdjustSingleParcela() {
    if ($('vendaFormaPgto').value !== 'Parcelado / Combinado') return;
    const rows = $('vendaParcelasList').querySelectorAll('.parcela-edit-row');
    if (rows.length === 1) {
      const total = getVendaTotalAtual();
      const entrada = Math.max(0, parseFloat($('vendaEntradaValor').value) || 0);
      const restante = Math.max(0, Number((total - entrada).toFixed(2)));
      rows[0].querySelector('.parcela-val').value = restante > 0 ? restante.toFixed(2) : '';
    }
    updateVendaParcelasResumo();
  }

  function updateVendaParcelasResumo() {
    if ($('vendaFormaPgto').value !== 'Parcelado / Combinado') return;
    const total = getVendaTotalAtual();
    const entrada = Math.max(0, parseFloat($('vendaEntradaValor').value) || 0);
    const parcelas = readParcelasEditor();
    const somaParcelas = parcelas.reduce((s, p) => s + p.valor, 0);
    const somaTotal = Number((entrada + somaParcelas).toFixed(2));
    const diff = Number((total - somaTotal).toFixed(2));

    const el = $('vendaParcelasResumo');
    let statusTxt = '✅ A soma (Entrada + Datas futuras) bate certinho com o total da venda!';
    if (Math.abs(diff) > 0.01) {
      statusTxt =
        diff > 0
          ? `⚠️ Faltam <strong>${formatMoney(diff)}</strong> para completar o total da venda (${formatMoney(total)}).`
          : `⚠️ Passou <strong>${formatMoney(-diff)}</strong> do total da venda (${formatMoney(total)}).`;
    }
    el.innerHTML = `
      Entra no caixa agora: <strong>${formatMoney(entrada)}</strong> • Fica a receber: <strong>${formatMoney(somaParcelas)}</strong><br>
      <small>${statusTxt}</small>
    `;
  }

  function onVendaPecaChange() {
    const peca = state.pecas.find((p) => p.id === $('vendaPecaId').value);
    const info = $('vendaPecaInfo');
    if (!peca) {
      info.hidden = true;
      return;
    }

    const qtdInput = $('vendaQtd');
    qtdInput.max = peca.quantidadeAtual;
    qtdInput.value = 1;
    qtdInput.readOnly = peca.tipo === 'unica' || peca.quantidadeAtual === 1;

    $('vendaValorUnit').value = peca.valorVendaSugerido ?? '';

    info.innerHTML = `
      <strong>${escapeHtml(peca.nome)}</strong> • Disponível: <strong>${peca.quantidadeAtual}</strong> • Você pagou: <strong>${formatMoney(peca.valorPago)}</strong> por unidade
    `;
    info.hidden = false;
    updateVendaPreview();
  }

  function updateVendaPreview() {
    const peca = state.pecas.find((p) => p.id === $('vendaPecaId').value);
    const preview = $('calcPreviewVenda');
    if (!peca) {
      preview.hidden = true;
      return;
    }

    const qtd = Math.max(1, parseInt($('vendaQtd').value, 10) || 1);
    const vendaUnit = parseFloat($('vendaValorUnit').value);
    if (Number.isNaN(vendaUnit)) {
      preview.hidden = true;
      return;
    }

    const custoTotal = qtd * (Number(peca.valorPago) || 0);
    const vendaTotal = qtd * vendaUnit;
    const lucro = vendaTotal - custoTotal;
    const margem = vendaTotal > 0 ? (lucro / vendaTotal) * 100 : 0;

    preview.classList.toggle('loss', lucro < 0);
    preview.innerHTML = `
      Total da venda: <strong>${formatMoney(vendaTotal)}</strong> • Lucro líquido: <strong>${formatMoney(lucro)}</strong> (${margem.toFixed(1).replace('.', ',')}% de margem)
    `;
    preview.hidden = false;
    autoAdjustSingleParcela();
  }

  async function handleSalvarVenda(e) {
    e.preventDefault();
    const peca = state.pecas.find((p) => p.id === $('vendaPecaId').value);
    if (!peca) return;

    const qtd = Math.max(1, parseInt($('vendaQtd').value, 10) || 1);
    if (qtd > peca.quantidadeAtual) {
      showToast(`Você só tem ${peca.quantidadeAtual} unidade(s) disponível(is).`, 'error');
      return;
    }

    const valorVendaUnit = Math.max(0, parseFloat($('vendaValorUnit').value) || 0);
    const valorPagoUnit = Number(peca.valorPago) || 0;
    const custoTotal = Number((qtd * valorPagoUnit).toFixed(2));
    const vendaTotal = Number((qtd * valorVendaUnit).toFixed(2));
    const lucro = Number((vendaTotal - custoTotal).toFixed(2));
    const formaPagamento = $('vendaFormaPgto').value;
    const isFiado = formaPagamento === 'Fiado / A receber';
    const isParcelado = formaPagamento === 'Parcelado / Combinado';
    const dataVenda = $('vendaData').value || todayISO();
    const cliente = $('vendaCliente').value.trim();
    const garantiaDias = Math.max(0, parseInt($('vendaGarantiaDias').value, 10) || 0);
    const garantiaAte = garantiaDias > 0 ? addDaysISO(dataVenda, garantiaDias) : null;

    let entradaValor = 0;
    let entradaFormaPagamento = null;
    let parcelas = null;
    let statusPagamento = isFiado ? 'pendente' : 'pago';

    if (isParcelado) {
      entradaValor = Number(Math.max(0, parseFloat($('vendaEntradaValor').value) || 0).toFixed(2));
      entradaFormaPagamento = $('vendaEntradaForma').value;
      const rawParcelas = readParcelasEditor().filter((p) => p.valor > 0);
      if (rawParcelas.length === 0) {
        showToast('Adicione pelo menos 1 data futura a receber (com valor maior que zero).', 'error');
        return;
      }
      const soma = Number((entradaValor + rawParcelas.reduce((s, p) => s + p.valor, 0)).toFixed(2));
      if (Math.abs(soma - vendaTotal) > 0.02) {
        showToast(`A soma da entrada + parcelas (${formatMoney(soma)}) precisa bater com o total da venda (${formatMoney(vendaTotal)}).`, 'error');
        return;
      }
      parcelas = rawParcelas.map((p) => ({
        id: uid('par'),
        valor: Number(p.valor.toFixed(2)),
        dataPrevista: p.dataPrevista || todayISO(),
        pago: false,
        dataPagamento: null,
        formaPagamento: null
      }));
      statusPagamento = 'parcial';
    }

    const venda = {
      id: uid('v'),
      pecaId: peca.id,
      pecaNome: peca.nome,
      pecaCodigo: peca.codigo || '',
      pecaSerial: peca.serial || '',
      pecaCategoria: peca.categoria || 'Geral',
      garantiaDias,
      garantiaAte,
      isKit: Boolean(peca.isKit),
      componentes: Array.isArray(peca.componentes) ? peca.componentes : null,
      quantidade: qtd,
      valorPagoUnitario: valorPagoUnit,
      valorVendaUnitario: valorVendaUnit,
      custoTotal,
      vendaTotal,
      lucro,
      formaPagamento,
      statusPagamento,
      entradaValor: isParcelado ? entradaValor : null,
      entradaFormaPagamento: isParcelado ? entradaFormaPagamento : null,
      parcelas,
      cliente,
      dataVenda,
      observacao: $('vendaObs').value.trim(),
      criadoEm: new Date().toISOString()
    };

    peca.quantidadeAtual = Math.max(0, peca.quantidadeAtual - qtd);
    state.vendas.push(venda);

    if (isParcelado) {
      if (entradaValor > 0) {
        state.caixa.push({
          id: uid('c'),
          tipo: 'entrada',
          origem: 'venda',
          referenciaId: venda.id,
          descricao: `Entrada venda: ${peca.nome} (${qtd}x)${cliente ? ' - ' + cliente : ''}`,
          valor: entradaValor,
          formaPagamento: entradaFormaPagamento,
          data: dataVenda,
          criadoEm: new Date().toISOString()
        });
      }
      closeModal('modalVenda');
      showToast(
        entradaValor > 0
          ? `Venda registrada! Entrou ${formatMoney(entradaValor)} no caixa e restam ${parcelas.length} data(s) a receber.`
          : `Venda registrada com ${parcelas.length} data(s) a receber!`,
        'success'
      );
      await saveData();
      return;
    }

    if (!isFiado && vendaTotal > 0) {
      state.caixa.push({
        id: uid('c'),
        tipo: 'entrada',
        origem: 'venda',
        referenciaId: venda.id,
        descricao: `Venda: ${peca.nome} (${qtd}x)${cliente ? ' - ' + cliente : ''}`,
        valor: vendaTotal,
        formaPagamento,
        data: dataVenda,
        criadoEm: new Date().toISOString()
      });
    }

    closeModal('modalVenda');
    showToast(`Venda registrada! Lucro: ${formatMoney(lucro)}`, 'success');
    if (peca.anuncioOlx || peca.anuncioFb) {
      setTimeout(() => showToast('📣 Lembre-se de remover o anúncio desta peça na OLX / Facebook!'), 600);
    }
    await saveData();
  }

  // --- Modal Confirmar Recebimento (Parcela ou Fiado) ---
  function openReceberModal(vendaId, parcelaId = '') {
    const venda = state.vendas.find((v) => v.id === vendaId);
    if (!venda) return;

    $('formReceber').reset();
    $('receberVendaId').value = venda.id;
    $('receberParcelaId').value = parcelaId || '';
    $('receberData').value = todayISO();

    if (parcelaId && Array.isArray(venda.parcelas)) {
      const idx = venda.parcelas.findIndex((p) => p.id === parcelaId);
      const par = venda.parcelas[idx];
      if (!par || par.pago) return;
      $('receberDescricao').textContent = `Parcela ${idx + 1} de "${venda.pecaNome}"${venda.cliente ? ' — ' + venda.cliente : ''} (prevista ${formatDateBR(par.dataPrevista)})`;
      $('receberValor').value = Number(par.valor).toFixed(2);
    } else {
      const valor = venda.isTroca ? Number(venda.valorVolta) || 0 : Number(venda.vendaTotal) || 0;
      $('receberDescricao').textContent = `${venda.isTroca ? 'Volta da troca' : 'Venda'}: "${venda.pecaNome}"${venda.cliente ? ' — ' + venda.cliente : ''}`;
      $('receberValor').value = valor.toFixed(2);
    }

    openModal('modalReceber');
  }

  async function handleConfirmarRecebimento(e) {
    e.preventDefault();
    const vendaId = $('receberVendaId').value;
    const parcelaId = $('receberParcelaId').value;
    const valorRecebido = Number(Math.max(0.01, parseFloat($('receberValor').value) || 0).toFixed(2));
    const dataPgto = $('receberData').value || todayISO();
    const forma = $('receberFormaPgto').value || 'Pix';

    const venda = state.vendas.find((v) => v.id === vendaId);
    if (!venda) return;

    if (parcelaId && Array.isArray(venda.parcelas)) {
      const idx = venda.parcelas.findIndex((p) => p.id === parcelaId);
      const par = venda.parcelas[idx];
      if (!par || par.pago) return;

      const valorOriginal = Number(par.valor) || 0;
      if (valorRecebido < valorOriginal - 0.01) {
        const diferenca = Number((valorOriginal - valorRecebido).toFixed(2));
        par.valor = valorRecebido;
        // Cria automaticamente uma nova parcela pendente com o restante que faltou
        venda.parcelas.splice(idx + 1, 0, {
          id: uid('par'),
          valor: diferenca,
          dataPrevista: addDaysISO(dataPgto, 15),
          pago: false,
          dataPagamento: null,
          formaPagamento: null
        });
      }

      par.pago = true;
      par.dataPagamento = dataPgto;
      par.formaPagamento = forma;

      const { pendente } = getVendaRecebidoEPendente(venda);
      venda.statusPagamento = pendente <= 0.01 ? 'pago' : 'parcial';

      state.caixa.push({
        id: uid('c'),
        tipo: 'entrada',
        origem: 'venda',
        referenciaId: venda.id,
        descricao: `Recebimento parcela ${idx + 1}: ${venda.pecaNome}${venda.cliente ? ' - ' + venda.cliente : ''}`,
        valor: valorRecebido,
        formaPagamento: forma,
        data: dataPgto,
        criadoEm: new Date().toISOString()
      });

      closeModal('modalReceber');
      showToast(
        pendente <= 0.01
          ? `Recebido ${formatMoney(valorRecebido)}! Venda quitada e lançada no caixa.`
          : `Recebido ${formatMoney(valorRecebido)} no caixa! Ainda falta ${formatMoney(pendente)}.`,
        'success'
      );
      await saveData();
      return;
    }

    // Fiado / A receber simples (venda ou volta de troca)
    venda.statusPagamento = 'pago';
    venda.formaPagamento = forma;
    state.caixa.push({
      id: uid('c'),
      tipo: 'entrada',
      origem: venda.isTroca ? 'troca' : 'venda',
      referenciaId: venda.id,
      descricao: venda.isTroca
        ? `Recebimento volta de troca: ${venda.pecaNome} → ${venda.trocaEntradaNome || ''}${venda.cliente ? ' - ' + venda.cliente : ''}`
        : `Recebimento: ${venda.pecaNome} (${venda.quantidade}x)${venda.cliente ? ' - ' + venda.cliente : ''}`,
      valor: valorRecebido,
      formaPagamento: forma,
      data: dataPgto,
      criadoEm: new Date().toISOString()
    });

    closeModal('modalReceber');
    showToast('Pagamento confirmado e lançado no caixa!', 'success');
    await saveData();
  }

  // --- Modal Troca de Peça ---
  function openNovaTrocaModal(preselectedPecaId = null) {
    const disponiveis = state.pecas.filter((p) => (Number(p.quantidadeAtual) || 0) > 0);
    if (disponiveis.length === 0) {
      showToast('Você precisa ter pelo menos 1 peça disponível no estoque para registrar uma troca.', 'error');
      return;
    }

    $('formTroca').reset();
    const select = $('trocaPecaSaidaId');
    select.innerHTML = disponiveis
      .map((p) => {
        const tag = p.isKit ? '🖥️ PC Montado' : p.tipo === 'unica' ? 'Peça única' : `${p.quantidadeAtual} un.`;
        const cod = p.codigo ? ` [#${p.codigo}]` : '';
        return `<option value="${p.id}">${escapeHtml(p.nome)}${escapeHtml(cod)} (${tag} • Custo: ${formatMoney(p.valorPago)})</option>`;
      })
      .join('');

    if (preselectedPecaId && disponiveis.some((p) => p.id === preselectedPecaId)) {
      select.value = preselectedPecaId;
    }

    $('trocaTipoVolta').value = 'recebo';
    $('trocaValorVolta').value = '0';
    $('trocaData').value = todayISO();
    onTrocaPecaChange();
    syncTrocaVoltaFields();
    openModal('modalTroca');
    setTimeout(() => $('trocaEntradaNome').focus(), 60);
  }

  function onTrocaPecaChange() {
    const peca = state.pecas.find((p) => p.id === $('trocaPecaSaidaId').value);
    const info = $('trocaPecaInfo');
    if (!peca) {
      info.hidden = true;
      return;
    }

    const qtdInput = $('trocaQtdSaida');
    qtdInput.max = peca.quantidadeAtual;
    qtdInput.value = 1;
    qtdInput.readOnly = peca.tipo === 'unica' || peca.isKit || peca.quantidadeAtual === 1;

    if (!$('trocaEntradaCategoria').value.trim() && peca.categoria) {
      $('trocaEntradaCategoria').value = peca.categoria;
    }

    info.innerHTML = `
      Saindo: <strong>${escapeHtml(peca.nome)}</strong> • Disponível: <strong>${peca.quantidadeAtual}</strong> • Seu custo: <strong>${formatMoney(peca.valorPago)}</strong>
    `;
    info.hidden = false;
    updateTrocaPreview();
  }

  function syncTrocaVoltaFields() {
    const tipo = $('trocaTipoVolta').value;
    const semVolta = tipo === 'nenhuma';
    $('trocaVoltaCampos').hidden = semVolta;
    $('trocaValorVolta').required = !semVolta;
    if (semVolta) {
      $('trocaValorVolta').value = '0';
    }
    const fiadoOpt = $('trocaFormaPgto').querySelector('option[value="Fiado / A receber"]');
    if (fiadoOpt) {
      fiadoOpt.disabled = tipo === 'pago';
      if (tipo === 'pago' && $('trocaFormaPgto').value === 'Fiado / A receber') {
        $('trocaFormaPgto').value = 'Pix';
      }
    }
    updateTrocaPreview();
  }

  function updateTrocaPreview() {
    const peca = state.pecas.find((p) => p.id === $('trocaPecaSaidaId').value);
    const preview = $('calcPreviewTroca');
    if (!peca) {
      preview.hidden = true;
      return;
    }

    const qtd = Math.max(1, parseInt($('trocaQtdSaida').value, 10) || 1);
    const custoSaida = qtd * (Number(peca.valorPago) || 0);
    const valorEntrada = parseFloat($('trocaEntradaValor').value);
    if (Number.isNaN(valorEntrada)) {
      preview.hidden = true;
      return;
    }

    const tipoVolta = $('trocaTipoVolta').value;
    const valorVolta = tipoVolta === 'nenhuma' ? 0 : Math.max(0, parseFloat($('trocaValorVolta').value) || 0);

    let valorOperacao = valorEntrada;
    let caixaResumo = 'Caixa: sem movimentação';
    if (tipoVolta === 'recebo') {
      valorOperacao = valorEntrada + valorVolta;
      caixaResumo = valorVolta > 0 ? `Caixa: +${formatMoney(valorVolta)}` : 'Caixa: sem movimentação';
    } else if (tipoVolta === 'pago') {
      valorOperacao = valorEntrada - valorVolta;
      caixaResumo = valorVolta > 0 ? `Caixa: -${formatMoney(valorVolta)}` : 'Caixa: sem movimentação';
    }

    const lucro = valorOperacao - custoSaida;
    preview.classList.toggle('loss', lucro < 0);
    preview.innerHTML = `
      Valor da operação: <strong>${formatMoney(valorOperacao)}</strong> • Lucro: <strong>${formatMoney(lucro)}</strong><br>
      <small>${caixaResumo} • Nova peça entra no estoque com custo de <strong>${formatMoney(valorEntrada)}</strong></small>
    `;
    preview.hidden = false;
  }

  async function handleSalvarTroca(e) {
    e.preventDefault();
    const pecaSaida = state.pecas.find((p) => p.id === $('trocaPecaSaidaId').value);
    if (!pecaSaida) return;

    const qtd = Math.max(1, parseInt($('trocaQtdSaida').value, 10) || 1);
    if (qtd > pecaSaida.quantidadeAtual) {
      showToast(`Você só tem ${pecaSaida.quantidadeAtual} unidade(s) disponível(is).`, 'error');
      return;
    }

    const entradaNome = $('trocaEntradaNome').value.trim();
    if (!entradaNome) return;

    const entradaValor = Math.max(0, parseFloat($('trocaEntradaValor').value) || 0);
    const entradaVendaRaw = $('trocaEntradaVendaSug').value.trim();
    const entradaVendaSug = entradaVendaRaw !== '' ? Math.max(0, parseFloat(entradaVendaRaw) || 0) : null;
    const entradaCategoria = $('trocaEntradaCategoria').value.trim() || pecaSaida.categoria || 'Geral';
    const entradaCodigo = $('trocaEntradaCodigo').value.trim();

    const tipoVolta = $('trocaTipoVolta').value;
    const valorVolta = tipoVolta === 'nenhuma' ? 0 : Math.max(0, parseFloat($('trocaValorVolta').value) || 0);
    const formaPagamento = tipoVolta === 'nenhuma' || valorVolta === 0 ? 'Troca direta' : $('trocaFormaPgto').value;
    const isFiado = tipoVolta === 'recebo' && valorVolta > 0 && formaPagamento === 'Fiado / A receber';

    const cliente = $('trocaCliente').value.trim();
    const dataTroca = $('trocaData').value || todayISO();
    const obs = $('trocaObs').value.trim();
    const garantiaDias = Math.max(0, parseInt($('trocaGarantiaDias').value, 10) || 0);
    const garantiaAte = garantiaDias > 0 ? addDaysISO(dataTroca, garantiaDias) : null;

    const valorPagoUnit = Number(pecaSaida.valorPago) || 0;
    const custoTotal = Number((qtd * valorPagoUnit).toFixed(2));
    const valorOperacao = Number(
      (tipoVolta === 'recebo' ? entradaValor + valorVolta : tipoVolta === 'pago' ? entradaValor - valorVolta : entradaValor).toFixed(2)
    );
    const lucro = Number((valorOperacao - custoTotal).toFixed(2));

    const vendaId = uid('t');
    const novaPecaId = uid('p');

    // 1. Dá baixa na peça que saiu do estoque
    pecaSaida.quantidadeAtual = Math.max(0, (Number(pecaSaida.quantidadeAtual) || 0) - qtd);

    // 2. Cadastra a peça recebida do cliente no estoque
    const pecaRecebida = {
      id: novaPecaId,
      nome: entradaNome,
      codigo: entradaCodigo,
      categoria: entradaCategoria,
      tipo: 'unica',
      quantidadeInicial: 1,
      quantidadeAtual: 1,
      valorPago: Number(entradaValor.toFixed(2)),
      valorVendaSugerido: entradaVendaSug,
      fornecedor: cliente ? `Troca (${cliente})` : 'Troca com cliente',
      dataEntrada: dataTroca,
      observacao: obs ? `Recebida na troca por ${pecaSaida.nome}. ${obs}` : `Recebida na troca por ${pecaSaida.nome}`,
      trocaOrigemId: vendaId,
      criadoEm: new Date().toISOString()
    };
    state.pecas.push(pecaRecebida);

    // 3. Registra a operação de troca no histórico de Vendas/Saídas
    const registroTroca = {
      id: vendaId,
      isTroca: true,
      pecaId: pecaSaida.id,
      pecaNome: pecaSaida.nome,
      pecaCodigo: pecaSaida.codigo || '',
      pecaSerial: pecaSaida.serial || '',
      pecaCategoria: pecaSaida.categoria || 'Geral',
      garantiaDias,
      garantiaAte,
      isKit: Boolean(pecaSaida.isKit),
      componentes: Array.isArray(pecaSaida.componentes) ? pecaSaida.componentes : null,
      quantidade: qtd,
      valorPagoUnitario: valorPagoUnit,
      valorVendaUnitario: Number((valorOperacao / qtd).toFixed(2)),
      custoTotal,
      vendaTotal: valorOperacao,
      lucro,
      trocaEntradaPecaId: novaPecaId,
      trocaEntradaNome: entradaNome,
      trocaEntradaValor: Number(entradaValor.toFixed(2)),
      tipoVolta,
      valorVolta: Number(valorVolta.toFixed(2)),
      formaPagamento,
      statusPagamento: isFiado ? 'pendente' : 'pago',
      cliente,
      dataVenda: dataTroca,
      observacao: obs,
      criadoEm: new Date().toISOString()
    };
    state.vendas.push(registroTroca);

    // 4. Lança a volta em dinheiro no Caixa (se houver)
    if (valorVolta > 0 && !isFiado) {
      const isEntradaCaixa = tipoVolta === 'recebo';
      state.caixa.push({
        id: uid('c'),
        tipo: isEntradaCaixa ? 'entrada' : 'saida',
        origem: 'troca',
        referenciaId: vendaId,
        descricao: isEntradaCaixa
          ? `Volta de troca: ${pecaSaida.nome} → ${entradaNome}${cliente ? ' (' + cliente + ')' : ''}`
          : `Volta paga na troca: ${pecaSaida.nome} → ${entradaNome}${cliente ? ' (' + cliente + ')' : ''}`,
        valor: Number(valorVolta.toFixed(2)),
        formaPagamento,
        data: dataTroca,
        criadoEm: new Date().toISOString()
      });
    }

    closeModal('modalTroca');
    showToast(`Troca registrada! "${entradaNome}" entrou no estoque.`, 'success');
    if (pecaSaida.anuncioOlx || pecaSaida.anuncioFb) {
      setTimeout(() => showToast('📣 Lembre-se de remover o anúncio da peça antiga na OLX / Facebook!'), 600);
    }
    await saveData();
  }

  // --- Modal Notas Fiscais, Pasta de Notas do PC e Editor de Tarja Preta ---
  function populateNotaPecaSelect(selectedPecaId = '') {
    const sel = $('notaPecaSelect');
    const items = [...state.pecas].sort((a, b) => (b.criadoEm || '').localeCompare(a.criadoEm || ''));
    sel.innerHTML =
      `<option value="">— Nota avulsa (sem vínculo no estoque) —</option>` +
      items
        .map((p) => {
          const tag = p.isKit ? '🖥️ PC' : p.quantidadeAtual <= 0 ? 'Vendido' : 'Estoque';
          return `<option value="${p.id}">${escapeHtml(p.nome)} (${tag})</option>`;
        })
        .join('');
    if (selectedPecaId && items.some((p) => p.id === selectedPecaId)) {
      sel.value = selectedPecaId;
    } else if (selectedPecaId) {
      // Peça já removida/componente específico de PC: adiciona opção preservando vínculo
      const opt = document.createElement('option');
      opt.value = selectedPecaId;
      opt.textContent = $('notaDescricao').value || 'Peça vinculada';
      sel.appendChild(opt);
      sel.value = selectedPecaId;
    }
  }

  function updateDraftNotaFileUI() {
    if (draftNotaFile && draftNotaFile.dataUrl) {
      const kb = Math.round((draftNotaFile.dataUrl.length * 3) / 4 / 1024);
      $('notaArquivoNome').textContent = `📎 ${draftNotaFile.name || 'Arquivo anexado'} (~${kb} KB)`;
      $('notaArquivoStatus').hidden = false;
    } else {
      $('notaArquivoNome').textContent = '';
      $('notaArquivoInput').value = '';
      $('notaArquivoStatus').hidden = true;
    }

    if (draftNotaClienteUrl) {
      const kb2 = Math.round((draftNotaClienteUrl.length * 3) / 4 / 1024);
      $('notaClienteNome').textContent = `🛡️ Cópia p/ Cliente (com dados ocultos) pronta (~${kb2} KB)`;
      $('notaClienteStatus').hidden = false;
    } else {
      $('notaClienteNome').textContent = '';
      $('notaClienteStatus').hidden = true;
    }
  }

  function openNotaModal(nota = null, prefill = null) {
    $('formNota').reset();
    draftNotaFile = null;
    draftNotaClienteUrl = null;
    $('notaId').value = nota ? nota.id : '';
    $('modalNotaTitulo').textContent = nota ? 'Editar Nota Fiscal' : '🧾 Adicionar Nota Fiscal';

    if (nota) {
      $('notaDescricao').value = nota.descricao || '';
      populateNotaPecaSelect(nota.pecaId || '');
      $('notaLoja').value = nota.loja || '';
      $('notaDataCompra').value = nota.dataCompra || todayISO();
      $('notaNumero').value = nota.numeroNf || '';
      $('notaGarantiaMeses').value = nota.garantiaMeses ?? 12;
      $('notaChave').value = nota.chaveAcesso || '';
      $('notaLink').value = nota.linkExterno || '';
      $('notaObs').value = nota.observacao || '';
      if (nota.arquivoDataUrl) {
        draftNotaFile = { name: nota.arquivoNome || 'nota', type: nota.arquivoTipo || 'image/jpeg', dataUrl: nota.arquivoDataUrl };
      }
      if (nota.arquivoClienteDataUrl) {
        draftNotaClienteUrl = nota.arquivoClienteDataUrl;
      }
    } else {
      $('notaDataCompra').value = prefill?.dataCompra || todayISO();
      $('notaGarantiaMeses').value = 12;
      $('notaDescricao').value = prefill?.descricao || '';
      $('notaLoja').value = prefill?.loja || '';
      populateNotaPecaSelect(prefill?.pecaId || '');
    }

    updateDraftNotaFileUI();
    openModal('modalNota');
    setTimeout(() => $('notaDescricao').focus(), 60);
  }

  function compressImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Falha ao ler imagem.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Imagem inválida.'));
        img.onload = () => {
          const maxDim = 1400;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.8));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function extractTextFromPdfDataUrl(dataUrl) {
    const pdfjsLib = await ensurePdfJsLoaded();
    const base64 = dataUrl.split(',')[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
    const maxPages = Math.min(pdf.numPages, 2);
    const lines = [];
    for (let p = 1; p <= maxPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      let lastY = null;
      let curLine = [];
      tc.items.forEach((item) => {
        const y = Math.round(item.transform[5]);
        if (lastY !== null && Math.abs(y - lastY) > 4) {
          if (curLine.length) lines.push(curLine.join(' ').replace(/\s+/g, ' ').trim());
          curLine = [];
        }
        if (item.str && item.str.trim()) curLine.push(item.str.trim());
        lastY = y;
      });
      if (curLine.length) lines.push(curLine.join(' ').replace(/\s+/g, ' ').trim());
    }
    return lines.filter(Boolean).join('\n');
  }

  function parseDanfeTextOffline(text) {
    const res = { descricao: '', loja: '', dataCompra: '', numeroNf: '', chaveAcesso: '' };
    if (!text || text.length < 20) return res;
    const upper = text.toUpperCase();

    // 1. Chave de acesso NF-e (44 dígitos com ou sem espaços)
    const chaveMatch = text.match(/\b(?:\d{4}[\s.-]?){11}\b/) || text.match(/\b\d{44}\b/);
    if (chaveMatch) {
      const digits = chaveMatch[0].replace(/\D/g, '');
      if (digits.length === 44) res.chaveAcesso = digits;
    }

    // 2. Loja conhecida (por nome ou CNPJ)
    const lojasConhecidas = [
      { re: /KABUM|05\.?570\.?714/, nome: 'KaBuM!' },
      { re: /PICHAU|BAZAR\s+PICHAU|09\.?376\.?495/, nome: 'Pichau' },
      { re: /TERABYTE|07\.?993\.?973/, nome: 'TerabyteShop' },
      { re: /AMAZON|15\.?436\.?940/, nome: 'Amazon' },
      { re: /MERCADO\s*LIVRE|EBAZAR|MELI\s+SERVICOS|03\.?007\.?331/, nome: 'Mercado Livre' },
      { re: /MAGAZINE\s+LUIZA|MAGALU|47\.?960\.?950/, nome: 'Magalu' },
      { re: /KALUNGA|43\.?283\.?811/, nome: 'Kalunga' },
      { re: /GIGANTEC|PATOLOCO/, nome: upper.includes('PATOLOCO') ? 'Patoloco' : 'GigaTec' },
      { re: /CASAS\s+BAHIA|VIA\s+VAREJO/, nome: 'Casas Bahia' },
      { re: /SHOPPING|SHOPEE/, nome: 'Shopee' }
    ];
    for (const item of lojasConhecidas) {
      if (item.re.test(upper)) {
        res.loja = item.nome;
        break;
      }
    }

    // Fallback de loja: procura razão social com LTDA / S.A / COMERCIO / EIRELI no topo
    if (!res.loja) {
      const linhas = text.split('\n').slice(0, 20);
      const emitLine = linhas.find(
        (l) => /\b(LTDA|S\.?A\.?|EIRELI|COMERCIO|INFORMATICA|TECNOLOGIA|ELETRONICOS)\b/i.test(l) && !/RECEBEMOS/i.test(l)
      );
      if (emitLine) {
        res.loja = emitLine.replace(/DANFE.*$/i, '').trim().slice(0, 45);
      }
    }

    // 3. Número da NF / Pedido
    const nfMatch = text.match(/N[º°o.]?\s*[:.]?\s*0*([0-9][0-9.]{2,11})/i);
    const pedMatch = text.match(/PEDIDO\s*(?:N[º°o.]?)?\s*[:#]?\s*([A-Z0-9-]{4,18})/i);
    if (nfMatch && pedMatch) {
      res.numeroNf = `NF ${nfMatch[1].replace(/\./g, '')} / Pedido ${pedMatch[1]}`;
    } else if (nfMatch) {
      res.numeroNf = `NF ${nfMatch[1].replace(/\./g, '')}`;
    } else if (pedMatch) {
      res.numeroNf = `Pedido ${pedMatch[1]}`;
    }

    // 4. Data da compra / emissão
    const emiMatch = text.match(/DATA\s+DA\s+EMISS[ÃA]O[\s\S]{0,60}?(\d{2})\/(\d{2})\/(\d{4})/i);
    const anyDateMatch = emiMatch || text.match(/\b(\d{2})\/(\d{2})\/(20\d{2})\b/);
    if (anyDateMatch) {
      const [, dd, mm, yyyy] = anyDateMatch;
      if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
        res.dataCompra = `${yyyy}-${mm}-${dd}`;
      }
    }

    // 5. Nome da peça (procura logo após DADOS DOS PRODUTOS / DESCRIÇÃO DO PRODUTO)
    const prodSectionIdx = upper.search(/DADOS\s+DOS?\s+PRODUTOS?|DESCRI[ÇC][ÃA]O\s+DO\s+PRODUTO/);
    if (prodSectionIdx >= 0) {
      const after = text.slice(prodSectionIdx).split('\n').slice(1, 18);
      const hardwareHint = /\b(SSD|NVME|HDD?|MEMORIA|RAM|DDR[345]|PLACA|RTX|GTX|RX\s?\d|RYZEN|INTEL|CORE\s?I|PROCESSADOR|FONTE|GABINETE|COOLER|WATER|MONITOR|TECLADO|MOUSE|HEADSET|NOTEBOOK|M\.2|KINGSTON|CORSAIR|ASUS|GIGABYTE|MSI|ASROCK|ADATA|CRUCIAL|SANDISK|SAMSUNG|WD|SEAGATE|AMD|NVIDIA|LOGITECH|REDRAGON)\b/i;
      let candidate = after.find((l) => hardwareHint.test(l) && l.length > 6);
      if (!candidate) {
        candidate = after.find(
          (l) =>
            l.length > 10 &&
            !/^(C[ÓO]D|NCM|CST|CFOP|UNID|QTD|V\.?\s*UNIT|DESCRI[ÇC][ÃA]O|VALOR|BASE|ICMS|IPI|ALIQ)/i.test(l) &&
            !/^[\d.,\s/-]+$/.test(l)
        );
      }
      if (candidate) {
        // Limpa código numérico inicial e colunas numéricas finais (NCM, CFOP, UN, valores)
        let clean = candidate
          .replace(/^[A-Z0-9._-]{3,16}\s+(?=[A-Za-zÀ-ÿ])/i, '')
          .replace(/\s+\d{8}\s+.*$/, '') // corta a partir do NCM (8 dígitos)
          .replace(/\s+\d{3,4}\s+\d{4}\s+.*$/, '')
          .trim();
        res.descricao = (clean || candidate).slice(0, 90);
      }
    }

    return res;
  }

  async function refineDanfeWithGemini(pdfText, offlineParsed) {
    const apiKey = (state.config.geminiApiKey || '').trim();
    if (!apiKey || !pdfText || pdfText.length < 30) return offlineParsed;
    try {
      const trecho = pdfText.slice(0, 5500);
      const prompt = [
        'Extraia os dados abaixo desta Nota Fiscal (DANFE) brasileira.',
        'IMPORTANTE: ignore CPF, endereço, telefone e valores pagos.',
        'Retorne APENAS um JSON válido com as chaves exatas:',
        '{"descricao":"nome limpo e comercial da peça principal (ou resumo curto se houver mais de 1)","loja":"nome popular da loja (ex: KaBuM!, Pichau, TerabyteShop, Amazon, Mercado Livre)","dataCompra":"YYYY-MM-DD","numeroNf":"número da NF ou pedido","chaveAcesso":"44 dígitos se existir ou vazio"}',
        '',
        'Texto da nota:',
        trecho
      ].join('\n');

      const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-3-flash', 'gemini-2.5-flash-lite'];
      for (const model of modelsToTry) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
            })
          }
        );
        if (!res.ok) continue;
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
        return {
          descricao: parsed.descricao || offlineParsed.descricao,
          loja: parsed.loja || offlineParsed.loja,
          dataCompra: /^\d{4}-\d{2}-\d{2}$/.test(parsed.dataCompra || '') ? parsed.dataCompra : offlineParsed.dataCompra,
          numeroNf: parsed.numeroNf || offlineParsed.numeroNf,
          chaveAcesso: (parsed.chaveAcesso || '').replace(/\D/g, '').length === 44 ? parsed.chaveAcesso.replace(/\D/g, '') : offlineParsed.chaveAcesso
        };
      }
    } catch {}
    return offlineParsed;
  }

  async function autoFillNotaFromPdf(dataUrl) {
    try {
      showToast('✨ Lendo dados da nota fiscal em PDF...');
      const pdfText = await extractTextFromPdfDataUrl(dataUrl);
      if (!pdfText || pdfText.trim().length < 20) {
        showToast('PDF anexado (nota em formato de imagem/escaneada — preencha os campos manualmente).');
        return;
      }

      const offline = parseDanfeTextOffline(pdfText);
      const dados = await refineDanfeWithGemini(pdfText, offline);

      let preenchidos = 0;
      if (dados.descricao && !$('notaDescricao').value.trim()) {
        $('notaDescricao').value = dados.descricao;
        preenchidos++;
      }
      if (dados.loja && !$('notaLoja').value.trim()) {
        $('notaLoja').value = dados.loja;
        preenchidos++;
      }
      if (dados.dataCompra) {
        $('notaDataCompra').value = dados.dataCompra;
        preenchidos++;
      }
      if (dados.numeroNf && !$('notaNumero').value.trim()) {
        $('notaNumero').value = dados.numeroNf;
        preenchidos++;
      }
      if (dados.chaveAcesso && !$('notaChave').value.trim()) {
        $('notaChave').value = dados.chaveAcesso;
        preenchidos++;
      }

      if (preenchidos > 0) {
        showToast(`✨ ${preenchidos} campo(s) preenchido(s) automaticamente pela nota! Confira antes de salvar.`, 'success');
      } else {
        showToast('PDF anexado! Confira os campos abaixo e clique em "Ocultar Dados p/ Cliente" se quiser tarjar.', 'success');
      }
    } catch (err) {
      console.warn('Erro ao ler texto do PDF:', err);
      showToast('PDF anexado! (Preencha os campos abaixo.)', 'success');
    }
  }

  async function handleNotaFileSelected(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.type === 'application/pdf') {
        if (file.size > 1.6 * 1024 * 1024) {
          showToast('PDF acima de 1,5 MB. Salve no Google Drive e cole o link abaixo (ou tire um print da nota).', 'error');
          e.target.value = '';
          return;
        }
        const dataUrl = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(r.result);
          r.onerror = () => rej(new Error('Erro ao ler PDF'));
          r.readAsDataURL(file);
        });
        draftNotaFile = { name: file.name, type: 'application/pdf', dataUrl };
        updateDraftNotaFileUI();
        await autoFillNotaFromPdf(dataUrl);
      } else if (file.type.startsWith('image/')) {
        const dataUrl = await compressImageFile(file);
        draftNotaFile = { name: file.name.replace(/\.[^.]+$/, '.jpg'), type: 'image/jpeg', dataUrl };
        updateDraftNotaFileUI();
        showToast('Imagem carregada! Clique em "🖍️ Ocultar Dados p/ Cliente" para gerar a versão tarjada.', 'success');
      } else {
        showToast('Envie um arquivo PDF ou imagem (JPG/PNG).', 'error');
        return;
      }
    } catch (err) {
      showToast('Erro ao processar arquivo: ' + (err.message || err), 'error');
    } finally {
      e.target.value = '';
    }
  }

  async function handleSalvarNota(e) {
    e.preventDefault();
    const id = $('notaId').value;
    const pecaId = $('notaPecaSelect').value || '';
    const peca = state.pecas.find((p) => p.id === pecaId);
    const descricao = $('notaDescricao').value.trim();
    const loja = $('notaLoja').value.trim();
    if (!descricao || !loja) return;

    const dataCompra = $('notaDataCompra').value || todayISO();
    const garantiaMeses = Math.max(0, parseInt($('notaGarantiaMeses').value, 10) || 0);
    const garantiaAte = garantiaMeses > 0 ? addMonthsISO(dataCompra, garantiaMeses) : null;

    const payload = {
      pecaId,
      pecaNome: peca ? peca.nome : descricao,
      descricao,
      loja,
      dataCompra,
      numeroNf: $('notaNumero').value.trim(),
      garantiaMeses,
      garantiaAte,
      chaveAcesso: $('notaChave').value.trim(),
      linkExterno: $('notaLink').value.trim(),
      observacao: $('notaObs').value.trim(),
      arquivoNome: draftNotaFile ? draftNotaFile.name : '',
      arquivoTipo: draftNotaFile ? draftNotaFile.type : '',
      arquivoDataUrl: draftNotaFile ? draftNotaFile.dataUrl : '',
      arquivoClienteDataUrl: draftNotaClienteUrl || ''
    };

    if (id) {
      const idx = state.notasFiscais.findIndex((n) => n.id === id);
      if (idx >= 0) {
        state.notasFiscais[idx] = { ...state.notasFiscais[idx], ...payload };
      }
      showToast('Nota fiscal atualizada!', 'success');
    } else {
      state.notasFiscais.push({
        id: uid('nf'),
        ...payload,
        criadoEm: new Date().toISOString()
      });
      showToast('Nota fiscal salva na nuvem!', 'success');
    }

    closeModal('modalNota');
    await saveData();
    if (currentNotasPcContext && !$('modalNotasPc').hidden) {
      renderNotasPcModalContent();
    }
  }

  function dataUrlToBlobUrl(dataUrl) {
    const parts = dataUrl.split(',');
    const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'application/octet-stream';
    const binary = atob(parts[1]);
    const arr = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([arr], { type: mime }));
  }

  function openVerNotaModal(notaId, verCopiaCliente = false) {
    const nota = state.notasFiscais.find((n) => n.id === notaId);
    if (!nota) return;
    currentViewerNotaId = nota.id;

    if (currentViewerBlobUrl) {
      URL.revokeObjectURL(currentViewerBlobUrl);
      currentViewerBlobUrl = null;
    }

    const useCliente = verCopiaCliente && Boolean(nota.arquivoClienteDataUrl);
    const dataUrl = useCliente ? nota.arquivoClienteDataUrl : nota.arquivoDataUrl;
    const isPdf = !useCliente && nota.arquivoTipo === 'application/pdf';

    $('verNotaTitulo').textContent = useCliente
      ? `🛡️ Cópia p/ Cliente — ${nota.descricao}`
      : `🧾 Nota Original — ${nota.descricao}`;

    const metaParts = [
      `<strong>${escapeHtml(nota.loja)}</strong>`,
      `Compra: ${formatDateBR(nota.dataCompra)}`
    ];
    if (nota.numeroNf) metaParts.push(`Pedido/NF: ${escapeHtml(nota.numeroNf)}`);
    if (nota.garantiaAte) metaParts.push(`Garantia fábrica até ${formatDateBR(nota.garantiaAte)}`);
    $('verNotaMeta').innerHTML = metaParts.join(' • ');

    const container = $('verNotaContainer');
    const btnBaixar = $('btnBaixarNotaAnexo');
    const btnTarjar = $('btnTarjarNotaAberta');

    btnTarjar.hidden = !nota.arquivoDataUrl;

    if (!dataUrl) {
      container.innerHTML = `<p class="text-muted">Nenhum arquivo anexado nesta nota.${nota.linkExterno ? ` <a href="${escapeHtml(nota.linkExterno)}" target="_blank" rel="noopener" style="color:var(--primary);">Abrir link externo ↗</a>` : ''}</p>`;
      btnBaixar.hidden = true;
    } else if (isPdf) {
      currentViewerBlobUrl = dataUrlToBlobUrl(dataUrl);
      container.innerHTML = `<iframe class="nf-viewer-frame" src="${currentViewerBlobUrl}"></iframe>`;
      btnBaixar.href = currentViewerBlobUrl;
      btnBaixar.download = nota.arquivoNome || `nota-${nota.id}.pdf`;
      btnBaixar.hidden = false;
    } else {
      container.innerHTML = `<img class="nf-viewer-img" src="${dataUrl}" alt="Nota Fiscal">`;
      btnBaixar.href = dataUrl;
      btnBaixar.download = useCliente
        ? `garantia-cliente-${normalizeText(nota.descricao).replace(/[^a-z0-9]+/g, '-').slice(0, 30)}.jpg`
        : nota.arquivoNome || `nota-${nota.id}.jpg`;
      btnBaixar.hidden = false;
    }

    openModal('modalVerNota');
  }

  // --- Pasta de Notas Fiscais do PC Montado ---
  function openNotasPcModal(pcObj) {
    if (!pcObj) return;
    currentNotasPcContext = {
      id: pcObj.id,
      nome: pcObj.nome || pcObj.pecaNome || 'PC Montado',
      componentes: Array.isArray(pcObj.componentes) ? pcObj.componentes : []
    };
    renderNotasPcModalContent();
    openModal('modalNotasPc');
  }

  function renderNotasPcModalContent() {
    if (!currentNotasPcContext) return;
    const ctx = currentNotasPcContext;
    $('notasPcTitulo').textContent = `🧾 Notas Fiscais — ${ctx.nome}`;

    const linhas = [];
    const notasUsadas = new Set();

    // 1. Cada componente do PC
    ctx.componentes.forEach((c) => {
      const notasComp = state.notasFiscais.filter((n) => n.pecaId === c.pecaId);
      notasComp.forEach((n) => notasUsadas.add(n.id));
      if (notasComp.length > 0) {
        notasComp.forEach((n) => {
          linhas.push(`
            <div class="pc-nf-item has-nf">
              <div>
                <strong>${c.quantidade}x ${escapeHtml(c.nome)}</strong>
                <div class="item-meta">
                  <span>Loja: <strong>${escapeHtml(n.loja)}</strong></span>
                  <span>Compra: ${formatDateBR(n.dataCompra)}</span>
                  ${n.numeroNf ? `<span>Pedido/NF: ${escapeHtml(n.numeroNf)}</span>` : ''}
                  ${n.garantiaAte ? `<span class="text-green">🛡️ Fábrica até ${formatDateBR(n.garantiaAte)}</span>` : ''}
                </div>
              </div>
              <div class="item-actions">
                ${n.arquivoClienteDataUrl ? `<button class="btn btn-sm btn-success" data-action="ver-nota-cliente" data-id="${n.id}">🛡️ Cópia Cliente</button>` : ''}
                ${n.arquivoDataUrl ? `<button class="btn btn-sm btn-primary" data-action="ver-nota" data-id="${n.id}">📄 Original</button>` : ''}
                ${n.arquivoDataUrl && !n.arquivoClienteDataUrl ? `<button class="btn btn-sm btn-amber" data-action="tarjar-nota" data-id="${n.id}">🖍️ Ocultar Dados</button>` : ''}
                ${n.linkExterno ? `<a href="${escapeHtml(n.linkExterno)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline">🔗 Link</a>` : ''}
              </div>
            </div>
          `);
        });
      } else {
        linhas.push(`
          <div class="pc-nf-item no-nf">
            <div>
              <strong>${c.quantidade}x ${escapeHtml(c.nome)}</strong>
              <div class="item-meta"><span>Sem nota fiscal vinculada (peça usada ou ainda não anexada)</span></div>
            </div>
            <div class="item-actions">
              <button class="btn btn-sm btn-outline" data-action="add-nota-comp" data-comp-id="${escapeHtml(c.pecaId)}" data-comp-nome="${escapeHtml(c.nome)}">+ Anexar NF</button>
            </div>
          </div>
        `);
      }
    });

    // 2. Notas vinculadas diretamente ao PC inteiro
    const notasDiretas = state.notasFiscais.filter((n) => n.pecaId === ctx.id && !notasUsadas.has(n.id));
    notasDiretas.forEach((n) => {
      linhas.push(`
        <div class="pc-nf-item has-nf">
          <div>
            <strong>${escapeHtml(n.descricao)}</strong> <span class="badge badge-purple">Vinculada ao PC</span>
            <div class="item-meta">
              <span>Loja: <strong>${escapeHtml(n.loja)}</strong></span>
              <span>Compra: ${formatDateBR(n.dataCompra)}</span>
              ${n.numeroNf ? `<span>Pedido/NF: ${escapeHtml(n.numeroNf)}</span>` : ''}
              ${n.garantiaAte ? `<span class="text-green">🛡️ Fábrica até ${formatDateBR(n.garantiaAte)}</span>` : ''}
            </div>
          </div>
          <div class="item-actions">
            ${n.arquivoClienteDataUrl ? `<button class="btn btn-sm btn-success" data-action="ver-nota-cliente" data-id="${n.id}">🛡️ Cópia Cliente</button>` : ''}
            ${n.arquivoDataUrl ? `<button class="btn btn-sm btn-primary" data-action="ver-nota" data-id="${n.id}">📄 Original</button>` : ''}
            ${n.arquivoDataUrl && !n.arquivoClienteDataUrl ? `<button class="btn btn-sm btn-amber" data-action="tarjar-nota" data-id="${n.id}">🖍️ Ocultar Dados</button>` : ''}
          </div>
        </div>
      `);
    });

    const totalNotas = getNotasDoPc(ctx).length;
    $('notasPcSubtitulo').textContent = `${totalNotas} nota(s) fiscal(is) encontradas para as peças desta máquina:`;
    $('notasPcList').innerHTML = linhas.length > 0 ? linhas.join('') : `<p class="text-muted">Nenhuma peça listada neste PC.</p>`;
  }

  function buildNotasPcResumoCliente() {
    if (!currentNotasPcContext) return '';
    const notas = getNotasDoPc(currentNotasPcContext);
    if (notas.length === 0) return '';
    const linhas = [
      `🛡️ *GARANTIAS DE FÁBRICA — ${currentNotasPcContext.nome}*`,
      ''
    ];
    notas.forEach((n) => {
      const linha = [`• *${n.descricao}* — Loja: ${n.loja}`, `Compra: ${formatDateBR(n.dataCompra)}`];
      if (n.numeroNf) linha.push(`Pedido/NF: ${n.numeroNf}`);
      if (n.garantiaAte) linha.push(`Garantia até: *${formatDateBR(n.garantiaAte)}*`);
      linhas.push(linha.join(' | '));
    });
    linhas.push('');
    linhas.push('_Guarde estas referências. Caso precise acionar a garantia junto à loja, é só me chamar!_');
    return linhas.join('\n');
  }

  // --- Editor de Tarja Preta (PDF e Foto) ---
  function ensurePdfJsLoaded() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (pdfJsPromise) return pdfJsPromise;
    pdfJsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      s.onload = () => {
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
          resolve(window.pdfjsLib);
        } else {
          reject(new Error('Falha ao carregar leitor de PDF.'));
        }
      };
      s.onerror = () => reject(new Error('Sem conexão para carregar leitor de PDF.'));
      document.head.appendChild(s);
    });
    return pdfJsPromise;
  }

  async function renderSourceToImage(dataUrl, mimeType) {
    if (mimeType === 'application/pdf') {
      const pdfjsLib = await ensurePdfJsLoaded();
      const base64 = dataUrl.split(',')[1];
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: 2.2 });
      const tmp = document.createElement('canvas');
      tmp.width = viewport.width;
      tmp.height = viewport.height;
      await page.render({ canvasContext: tmp.getContext('2d'), viewport }).promise;
      return await new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = () => rej(new Error('Erro ao renderizar página do PDF.'));
        img.src = tmp.toDataURL('image/jpeg', 0.9);
      });
    }
    return await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('Erro ao carregar imagem.'));
      img.src = dataUrl;
    });
  }

  function applyRedactorZoom() {
    if (!redactorContext) return;
    const canvas = $('tarjaCanvas');
    const wrap = $('tarjaCanvasWrap');
    const baseFitWidth = Math.max(280, (wrap.clientWidth || 660) - 24);
    const targetWidth = Math.round(baseFitWidth * redactorContext.zoom);
    canvas.style.width = `${targetWidth}px`;
    canvas.style.height = 'auto';
    $('btnTarjaZoomReset').textContent = `${Math.round(redactorContext.zoom * 100)}%`;
  }

  async function openTarjaEditor({ mode, notaId = null, dataUrl, mimeType }) {
    if (!dataUrl) {
      showToast('Anexe um PDF ou imagem primeiro para aplicar tarjas.', 'error');
      return;
    }
    showToast('Preparando editor...');
    try {
      const img = await renderSourceToImage(dataUrl, mimeType);
      const canvas = $('tarjaCanvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;

      redactorContext = {
        mode,
        notaId,
        img,
        rects: [],
        color: $('tarjaCor').value || '#ffffff',
        zoom: 1,
        drawing: false,
        startX: 0,
        startY: 0,
        curX: 0,
        curY: 0
      };
      openModal('modalTarjaNota');
      drawRedactorCanvas(true);
      requestAnimationFrame(() => applyRedactorZoom());
    } catch (err) {
      showToast('Não foi possível abrir o editor: ' + (err.message || err), 'error');
    }
  }

  function drawRedactorCanvas(showGuides = true) {
    if (!redactorContext) return;
    const canvas = $('tarjaCanvas');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(redactorContext.img, 0, 0, canvas.width, canvas.height);

    // Tarjas confirmadas (cor sólida permanente; borda guia leve apenas no modo edição)
    redactorContext.rects.forEach((r) => {
      const col = r.color || redactorContext.color || '#ffffff';
      ctx.fillStyle = col;
      ctx.fillRect(r.x, r.y, r.w, r.h);
      if (showGuides && col === '#ffffff') {
        ctx.save();
        ctx.strokeStyle = 'rgba(15, 118, 110, 0.55)';
        ctx.lineWidth = Math.max(1.5, canvas.width / 500);
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
        ctx.restore();
      }
    });

    // Tarja sendo desenhada agora
    if (redactorContext.drawing && showGuides) {
      const x = Math.min(redactorContext.startX, redactorContext.curX);
      const y = Math.min(redactorContext.startY, redactorContext.curY);
      const w = Math.abs(redactorContext.curX - redactorContext.startX);
      const h = Math.abs(redactorContext.curY - redactorContext.startY);
      const col = redactorContext.color || '#ffffff';
      ctx.fillStyle = col === '#ffffff' ? 'rgba(255, 255, 255, 0.85)' : 'rgba(0, 0, 0, 0.78)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#0f766e';
      ctx.lineWidth = Math.max(2, canvas.width / 350);
      ctx.strokeRect(x, y, w, h);
    }

    $('tarjaCountBadge').textContent = `${redactorContext.rects.length} tarja(s)`;
  }

  function getCanvasCoords(e) {
    const canvas = $('tarjaCanvas');
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  function applyDanfePresetTarjas() {
    if (!redactorContext) return;
    const canvas = $('tarjaCanvas');
    const W = canvas.width;
    const H = canvas.height;
    const col = redactorContext.color || '#ffffff';
    redactorContext.rects.push(
      { x: W * 0.52, y: H * 0.08, w: W * 0.45, h: H * 0.13, color: col },
      { x: W * 0.03, y: H * 0.25, w: W * 0.75, h: H * 0.11, color: col },
      { x: W * 0.03, y: H * 0.40, w: W * 0.94, h: H * 0.08, color: col },
      { x: W * 0.68, y: H * 0.52, w: W * 0.29, h: H * 0.28, color: col }
    );
    drawRedactorCanvas(true);
    showToast('Pré-tarja DANFE aplicada! Use o zoom ou Desfazer/Limpar para ajustar.');
  }

  function exportRedactedDataUrl() {
    if (!redactorContext) return null;
    redactorContext.drawing = false;
    // Renderiza LIMPO sem bordas tracejadas para o arquivo final do cliente
    drawRedactorCanvas(false);
    const src = $('tarjaCanvas');
    const maxDim = 1500;
    let w = src.width;
    let h = src.height;
    if (w > maxDim || h > maxDim) {
      if (w >= h) {
        h = Math.round((h * maxDim) / w);
        w = maxDim;
      } else {
        w = Math.round((w * maxDim) / h);
        h = maxDim;
      }
    }
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d').drawImage(src, 0, 0, w, h);
    const dataUrl = out.toDataURL('image/jpeg', 0.85);
    // Restaura as guias no editor caso o usuário continue editando
    drawRedactorCanvas(true);
    return dataUrl;
  }

  // --- Modal Recibo e Termo de Garantia (WhatsApp e PDF) ---
  function getReceiptCode(v) {
    return '#' + String(v.id || '').slice(-6).toUpperCase();
  }

  function buildReceiptWhatsApp(v) {
    const loja = state.config.nomeNegocio || 'Controle de Peças';
    const hasParcelas = Array.isArray(v.parcelas) && v.parcelas.length > 0;
    const { recebido, pendente } = getVendaRecebidoEPendente(v);
    const linhas = [];

    linhas.push(`🧾 *COMPROVANTE DE ${v.isTroca ? 'TROCA' : 'VENDA'} ${getReceiptCode(v)}*`);
    linhas.push(`🏪 *${loja}*`);
    linhas.push(`📅 Data: ${formatDateBR(v.dataVenda)}`);
    if (v.cliente) linhas.push(`👤 Cliente: ${v.cliente}`);
    linhas.push('────────────────────');

    linhas.push(`📦 *Item:* ${v.quantidade}x ${v.pecaNome}`);
    if (v.pecaSerial) linhas.push(`🔒 Nº de Série (S/N): ${v.pecaSerial}`);

    if (Array.isArray(v.componentes) && v.componentes.length > 0) {
      linhas.push('🖥️ *Peças inclusas:*');
      v.componentes.forEach((c) => linhas.push(`   • ${c.quantidade}x ${c.nome}`));
    }

    if (v.isTroca && v.trocaEntradaNome) {
      linhas.push(`🔄 *Peça entregue na troca:* ${v.trocaEntradaNome} (avaliada em ${formatMoney(v.trocaEntradaValor)})`);
      if (v.tipoVolta === 'recebo' && Number(v.valorVolta) > 0) {
        linhas.push(`💵 *Volta paga pelo cliente:* ${formatMoney(v.valorVolta)} (${v.formaPagamento})`);
      } else if (v.tipoVolta === 'pago' && Number(v.valorVolta) > 0) {
        linhas.push(`💵 *Volta paga pela loja:* ${formatMoney(v.valorVolta)} (${v.formaPagamento})`);
      } else {
        linhas.push('🤝 *Troca direta (sem volta)*');
      }
    } else {
      linhas.push(`💰 *Valor total:* ${formatMoney(v.vendaTotal)}`);
      if (hasParcelas) {
        if (Number(v.entradaValor) > 0) {
          linhas.push(`✅ Entrada paga: ${formatMoney(v.entradaValor)} (${v.entradaFormaPagamento || 'Dinheiro'})`);
        }
        linhas.push('📅 *Parcelas combinadas:*');
        v.parcelas.forEach((par, idx) => {
          linhas.push(
            `   ${par.pago ? '✅' : '⏳'} Parcela ${idx + 1}: ${formatMoney(par.valor)} — ${
              par.pago ? `Paga em ${formatDateBR(par.dataPagamento)}` : `Prevista ${formatDateBR(par.dataPrevista)}`
            }`
          );
        });
        linhas.push(`📊 Pago: ${formatMoney(recebido)} | Falta: ${formatMoney(pendente)}`);
      } else {
        linhas.push(`💳 *Pagamento:* ${v.formaPagamento}${v.statusPagamento === 'pendente' ? ' (A receber)' : ''}`);
      }
    }

    linhas.push('────────────────────');
    if (Number(v.garantiaDias) > 0 && v.garantiaAte) {
      linhas.push(`🛡️ *GARANTIA:* ${v.garantiaDias} dias (válida até *${formatDateBR(v.garantiaAte)}*)`);
      linhas.push('_Cobre defeitos de funcionamento em uso normal. Não cobre mau uso, queda, descarga elétrica, oxidação ou violação do nº de série._');
    } else {
      linhas.push('ℹ️ Item testado e entregue no estado, sem garantia adicional.');
    }

    if (v.observacao) {
      linhas.push(`📝 Obs.: ${v.observacao}`);
    }
    linhas.push('');
    linhas.push('Obrigado pela preferência! 🤝');
    return linhas.join('\n');
  }

  function openReciboModal(vendaId) {
    const v = state.vendas.find((item) => item.id === vendaId);
    if (!v) return;
    currentReceiptVendaId = v.id;

    const loja = state.config.nomeNegocio || 'Controle de Peças';
    const hasParcelas = Array.isArray(v.parcelas) && v.parcelas.length > 0;
    const { recebido, pendente } = getVendaRecebidoEPendente(v);

    const compsHtml =
      Array.isArray(v.componentes) && v.componentes.length > 0
        ? `<div style="margin-top:6px;"><strong>Peças do PC:</strong><ul style="margin:4px 0 0 18px;">${v.componentes
            .map((c) => `<li>${c.quantidade}x ${escapeHtml(c.nome)}</li>`)
            .join('')}</ul></div>`
        : '';

    const parcelasHtml = hasParcelas
      ? `<div style="margin-top:6px;">
          ${Number(v.entradaValor) > 0 ? `<div>✅ Entrada: <strong>${formatMoney(v.entradaValor)}</strong> (${escapeHtml(v.entradaFormaPagamento || 'Dinheiro')})</div>` : ''}
          ${v.parcelas
            .map(
              (par, idx) =>
                `<div>${par.pago ? '✅' : '⏳'} Parcela ${idx + 1}: <strong>${formatMoney(par.valor)}</strong> — ${
                  par.pago ? `Paga em ${formatDateBR(par.dataPagamento)}` : `Prevista para ${formatDateBR(par.dataPrevista)}`
                }</div>`
            )
            .join('')}
          <div style="margin-top:4px;">Recebido: <strong>${formatMoney(recebido)}</strong> • Restante: <strong>${formatMoney(pendente)}</strong></div>
        </div>`
      : '';

    const garantiaHtml =
      Number(v.garantiaDias) > 0 && v.garantiaAte
        ? `<div class="receipt-warranty">
            <strong>🛡️ Termo de Garantia (${v.garantiaDias} dias — válida até ${formatDateBR(v.garantiaAte)})</strong><br>
            Cobre defeitos de funcionamento em uso normal. Não cobre mau uso, queda, descarga elétrica, oxidação ou alteração/remoção do número de série.
          </div>`
        : `<div class="text-muted">ℹ️ Item testado e entregue no estado, sem garantia adicional.</div>`;

    $('receiptPreview').innerHTML = `
      <div class="receipt-header">
        <div>
          <h4>${escapeHtml(loja)}</h4>
          <small class="text-muted">Comprovante de ${v.isTroca ? 'Troca' : 'Venda'} ${getReceiptCode(v)}</small>
        </div>
        <div style="text-align:right;">
          <strong>${formatDateBR(v.dataVenda)}</strong><br>
          <small class="text-muted">${v.cliente ? escapeHtml(v.cliente) : 'Cliente não informado'}</small>
        </div>
      </div>

      <div class="receipt-block">
        <div><strong>Item:</strong> ${v.quantidade}x ${escapeHtml(v.pecaNome)}</div>
        ${v.pecaSerial ? `<div><strong>Nº de Série (S/N):</strong> ${escapeHtml(v.pecaSerial)}</div>` : ''}
        ${compsHtml}
        ${
          v.isTroca && v.trocaEntradaNome
            ? `<div style="margin-top:6px;"><strong>Peça recebida na troca:</strong> ${escapeHtml(v.trocaEntradaNome)} (${formatMoney(v.trocaEntradaValor)})</div>`
            : ''
        }
      </div>

      <div class="receipt-block">
        <div><strong>Valor ${v.isTroca ? 'da operação' : 'total'}:</strong> ${formatMoney(v.vendaTotal)}</div>
        ${
          v.isTroca
            ? `<div><strong>Volta:</strong> ${
                v.tipoVolta === 'recebo' && Number(v.valorVolta) > 0
                  ? `+${formatMoney(v.valorVolta)} (${escapeHtml(v.formaPagamento)})`
                  : v.tipoVolta === 'pago' && Number(v.valorVolta) > 0
                    ? `Loja pagou ${formatMoney(v.valorVolta)} (${escapeHtml(v.formaPagamento)})`
                    : 'Sem volta (troca direta)'
              }</div>`
            : !hasParcelas
              ? `<div><strong>Forma de pagamento:</strong> ${escapeHtml(v.formaPagamento)}${v.statusPagamento === 'pendente' ? ' (A receber)' : ''}</div>`
              : ''
        }
        ${parcelasHtml}
        ${v.observacao ? `<div style="margin-top:6px;"><strong>Observação:</strong> ${escapeHtml(v.observacao)}</div>` : ''}
      </div>

      ${garantiaHtml}
    `;

    openModal('modalRecibo');
  }

  function printReceiptPdf() {
    const v = state.vendas.find((item) => item.id === currentReceiptVendaId);
    if (!v) return;
    const htmlContent = $('receiptPreview').innerHTML;
    const win = window.open('', '_blank', 'width=720,height=850');
    if (!win) {
      showToast('Permita pop-ups para imprimir ou salvar o recibo em PDF.', 'error');
      return;
    }
    win.document.write(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Recibo ${getReceiptCode(v)}</title>
  <style>
    body { font-family: Arial, sans-serif; color: #111827; padding: 32px; max-width: 680px; margin: 0 auto; line-height: 1.5; }
    .receipt-header { display: flex; justify-content: space-between; border-bottom: 2px solid #0f766e; padding-bottom: 12px; margin-bottom: 16px; }
    h4 { margin: 0; font-size: 20px; color: #0f766e; }
    .receipt-block { border-bottom: 1px dashed #cbd5e1; padding: 12px 0; }
    .receipt-warranty { background: #f0fdfa; border: 1px solid #99f6e4; color: #115e59; padding: 12px; border-radius: 8px; margin-top: 14px; font-size: 13px; }
    .sign-line { margin-top: 48px; display: flex; justify-content: space-between; gap: 40px; }
    .sign-box { flex: 1; border-top: 1px solid #64748b; padding-top: 6px; text-align: center; font-size: 12px; color: #475569; }
    @media print { body { padding: 10px; } }
  </style>
</head>
<body>
  ${htmlContent}
  <div class="sign-line">
    <div class="sign-box">Assinatura do Vendedor (${escapeHtml(state.config.nomeNegocio || 'Loja')})</div>
    <div class="sign-box">Assinatura do Cliente${v.cliente ? ' (' + escapeHtml(v.cliente) + ')' : ''}</div>
  </div>
  <script>window.onload = function(){ window.print(); };<\/script>
</body>
</html>`);
    win.document.close();
  }

  // --- Modal Calculadora de Maquininha de Cartão ---
  const CARD_MODALITIES = [
    { key: 'debito', label: 'Débito', parcelas: 1 },
    { key: 'x1', label: 'Crédito 1x', parcelas: 1 },
    { key: 'x2', label: 'Crédito 2x', parcelas: 2 },
    { key: 'x3', label: 'Crédito 3x', parcelas: 3 },
    { key: 'x4', label: 'Crédito 4x', parcelas: 4 },
    { key: 'x5', label: 'Crédito 5x', parcelas: 5 },
    { key: 'x6', label: 'Crédito 6x', parcelas: 6 },
    { key: 'x7', label: 'Crédito 7x', parcelas: 7 },
    { key: 'x8', label: 'Crédito 8x', parcelas: 8 },
    { key: 'x9', label: 'Crédito 9x', parcelas: 9 },
    { key: 'x10', label: 'Crédito 10x', parcelas: 10 },
    { key: 'x11', label: 'Crédito 11x', parcelas: 11 },
    { key: 'x12', label: 'Crédito 12x', parcelas: 12 }
  ];

  function openMaquininhaModal(valorInicial = null) {
    if (valorInicial !== null && Number(valorInicial) > 0) {
      $('maqValorBase').value = Number(valorInicial).toFixed(2);
    }
    renderMaquininhaTabela();
    openModal('modalMaquininha');
  }

  function getTaxasAtuaisMaq() {
    const saved = { ...DEFAULT_CARD_RATES, ...(state.config.taxasCartao || {}) };
    const inputs = $('maqTabelaBody').querySelectorAll('[data-rate-key]');
    if (inputs.length > 0) {
      inputs.forEach((inp) => {
        const val = parseFloat(inp.value);
        if (!Number.isNaN(val) && val >= 0 && val < 99) {
          saved[inp.dataset.rateKey] = val;
        }
      });
    }
    return saved;
  }

  function renderMaquininhaTabela(preserveInputs = false) {
    const valorBase = Math.max(0, parseFloat($('maqValorBase').value) || 0);
    const modo = $('maqModo').value || 'repassar';
    const taxas = preserveInputs ? getTaxasAtuaisMaq() : { ...DEFAULT_CARD_RATES, ...(state.config.taxasCartao || {}) };
    const tbody = $('maqTabelaBody');

    if (preserveInputs && tbody.children.length === CARD_MODALITIES.length) {
      CARD_MODALITIES.forEach((m, idx) => {
        const taxa = Number(taxas[m.key]) || 0;
        const totalCobrar = modo === 'repassar' ? valorBase / (1 - taxa / 100) : valorBase;
        const liquido = modo === 'repassar' ? valorBase : valorBase * (1 - taxa / 100);
        const parcela = totalCobrar / m.parcelas;
        const tr = tbody.children[idx];
        tr.querySelector('.maq-total').textContent = formatMoney(totalCobrar);
        tr.querySelector('.maq-parc').textContent = `${m.parcelas}x de ${formatMoney(parcela)}`;
        tr.querySelector('.maq-liq').textContent = formatMoney(liquido);
      });
      return;
    }

    tbody.innerHTML = CARD_MODALITIES.map((m) => {
      const taxa = Number(taxas[m.key]) || 0;
      const totalCobrar = modo === 'repassar' ? valorBase / (1 - taxa / 100) : valorBase;
      const liquido = modo === 'repassar' ? valorBase : valorBase * (1 - taxa / 100);
      const parcela = totalCobrar / m.parcelas;
      return `
        <tr>
          <td><strong>${m.label}</strong></td>
          <td><input type="number" class="input rate-input" data-rate-key="${m.key}" min="0" max="50" step="0.01" value="${taxa.toFixed(2)}"></td>
          <td class="maq-total"><strong>${formatMoney(totalCobrar)}</strong></td>
          <td class="maq-parc">${m.parcelas}x de ${formatMoney(parcela)}</td>
          <td class="maq-liq text-green"><strong>${formatMoney(liquido)}</strong></td>
        </tr>
      `;
    }).join('');
  }

  function buildSimulacaoWhatsApp() {
    const valorBase = Math.max(0, parseFloat($('maqValorBase').value) || 0);
    const modo = $('maqModo').value || 'repassar';
    const taxas = getTaxasAtuaisMaq();
    const linhas = [
      `💳 *Simulação de Pagamento:*`,
      `✅ À vista (Pix / Dinheiro): *${formatMoney(valorBase)}*`,
      ''
    ];
    const destaqueKeys = ['debito', 'x1', 'x2', 'x3', 'x6', 'x10', 'x12'];
    CARD_MODALITIES.filter((m) => destaqueKeys.includes(m.key)).forEach((m) => {
      const taxa = Number(taxas[m.key]) || 0;
      const total = modo === 'repassar' ? valorBase / (1 - taxa / 100) : valorBase;
      const parc = total / m.parcelas;
      if (m.parcelas === 1) {
        linhas.push(`• ${m.label}: ${formatMoney(total)}`);
      } else {
        linhas.push(`• ${m.parcelas}x de ${formatMoney(parc)} (total ${formatMoney(total)})`);
      }
    });
    return linhas.join('\n');
  }

  // --- Modal Caixa ---
  function openMovCaixaModal() {
    $('formCaixa').reset();
    $('caixaData').value = todayISO();
    openModal('modalCaixa');
    setTimeout(() => $('caixaDescricao').focus(), 60);
  }

  async function handleSalvarCaixa(e) {
    e.preventDefault();
    const valor = Math.max(0.01, parseFloat($('caixaValor').value) || 0);
    const mov = {
      id: uid('c'),
      tipo: $('caixaTipo').value,
      origem: 'manual',
      referenciaId: null,
      descricao: $('caixaDescricao').value.trim(),
      valor: Number(valor.toFixed(2)),
      formaPagamento: $('caixaFormaPgto').value,
      data: $('caixaData').value || todayISO(),
      criadoEm: new Date().toISOString()
    };
    if (!mov.descricao) return;

    state.caixa.push(mov);
    closeModal('modalCaixa');
    showToast('Movimentação salva no caixa!', 'success');
    await saveData();
  }

  // --- Ações em itens existentes ---
  async function handleActionClick(e) {
    const gotoBtn = e.target.closest('[data-goto-tab]');
    if (gotoBtn) {
      switchTab(gotoBtn.dataset.gotoTab);
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;

    if (action === 'vender') {
      openNovaVendaModal(id);
    } else if (action === 'trocar') {
      openNovaTrocaModal(id);
    } else if (action === 'anunciar') {
      openAnuncioModal(id);
    } else if (action === 'add-nota-peca') {
      const peca = state.pecas.find((p) => p.id === id);
      if (peca) {
        openNotaModal(null, {
          pecaId: peca.id,
          descricao: peca.nome,
          loja: peca.fornecedor || '',
          dataCompra: peca.dataEntrada || todayISO()
        });
      }
    } else if (action === 'ver-nota-peca') {
      const nota = state.notasFiscais.find((n) => n.pecaId === id);
      if (nota) openVerNotaModal(nota.id, Boolean(nota.arquivoClienteDataUrl));
      else {
        const peca = state.pecas.find((p) => p.id === id);
        if (peca) openNotaModal(null, { pecaId: peca.id, descricao: peca.nome, loja: peca.fornecedor || '', dataCompra: peca.dataEntrada || todayISO() });
      }
    } else if (action === 'notas-pc') {
      const pc = state.pecas.find((p) => p.id === id);
      if (pc) openNotasPcModal(pc);
    } else if (action === 'notas-venda-pc') {
      const v = state.vendas.find((item) => item.id === id);
      if (v) openNotasPcModal({ id: v.pecaId, nome: v.pecaNome, componentes: v.componentes || [] });
    } else if (action === 'add-nota-comp') {
      openNotaModal(null, {
        pecaId: btn.dataset.compId || '',
        descricao: btn.dataset.compNome || ''
      });
    } else if (action === 'ver-nota') {
      openVerNotaModal(id, false);
    } else if (action === 'ver-nota-cliente') {
      openVerNotaModal(id, true);
    } else if (action === 'tarjar-nota') {
      const nota = state.notasFiscais.find((n) => n.id === id);
      if (nota && nota.arquivoDataUrl) {
        openTarjaEditor({ mode: 'saved', notaId: nota.id, dataUrl: nota.arquivoDataUrl, mimeType: nota.arquivoTipo });
      }
    } else if (action === 'editar-nota') {
      const nota = state.notasFiscais.find((n) => n.id === id);
      if (nota) openNotaModal(nota);
    } else if (action === 'excluir-nota') {
      const nota = state.notasFiscais.find((n) => n.id === id);
      if (!nota) return;
      if (!confirm(`Excluir a nota fiscal "${nota.descricao}" (${nota.loja})?`)) return;
      state.notasFiscais = state.notasFiscais.filter((n) => n.id !== id);
      showToast('Nota fiscal removida.');
      await saveData();
    } else if (action === 'editar-pc') {
      const pc = state.pecas.find((p) => p.id === id && p.isKit);
      if (pc) openMontarPcModal(pc);
    } else if (action === 'toggle-pc-parts') {
      if (expandedPcs.has(id)) expandedPcs.delete(id);
      else expandedPcs.add(id);
      renderEstoque();
    } else if (action === 'desmontar-pc') {
      const pc = state.pecas.find((p) => p.id === id && p.isKit);
      if (!pc) return;
      if (!confirm(`Desmontar "${pc.nome}"?\nTodas as ${pc.componentes.length} peça(s) voltarão automaticamente para o estoque.`)) return;

      pc.componentes.forEach((c) => {
        const original = state.pecas.find((p) => p.id === c.pecaId);
        if (original) {
          original.quantidadeAtual = (Number(original.quantidadeAtual) || 0) + (Number(c.quantidade) || 1);
        } else {
          state.pecas.push({
            id: uid('p'),
            nome: c.nome,
            codigo: c.codigo || '',
            categoria: c.categoria || 'Geral',
            tipo: c.tipoOriginal || 'multipla',
            quantidadeInicial: c.quantidade,
            quantidadeAtual: c.quantidade,
            valorPago: c.valorPagoUnitario,
            valorVendaSugerido: c.valorVendaSugerido ?? null,
            fornecedor: `Devolvido de ${pc.nome}`,
            dataEntrada: todayISO(),
            observacao: '',
            criadoEm: new Date().toISOString()
          });
        }
      });

      state.pecas = state.pecas.filter((p) => p.id !== id);
      expandedPcs.delete(id);
      showToast('PC desmontado! Peças devolvidas ao estoque.', 'success');
      await saveData();
    } else if (action === 'repor') {
      openReporModal(id);
    } else if (action === 'editar-peca') {
      const peca = state.pecas.find((p) => p.id === id);
      if (peca) openNovaPecaModal(peca);
    } else if (action === 'excluir-peca') {
      const peca = state.pecas.find((p) => p.id === id);
      if (!peca) return;
      if (!confirm(`Deseja excluir a peça "${peca.nome}" do estoque?\n(As vendas antigas dela continuam no histórico.)`)) return;
      state.pecas = state.pecas.filter((p) => p.id !== id);
      const temCompraNoCaixa = state.caixa.some((c) => c.origem === 'compra' && c.referenciaId === id);
      if (temCompraNoCaixa && confirm('Também deseja remover do Caixa o lançamento de compra desta peça?')) {
        state.caixa = state.caixa.filter((c) => !(c.origem === 'compra' && c.referenciaId === id));
      }
      showToast('Peça removida do estoque.');
      await saveData();
    } else if (action === 'receber-venda') {
      openReceberModal(id);
    } else if (action === 'receber-parcela') {
      openReceberModal(id, btn.dataset.parcelaId || '');
    } else if (action === 'recibo') {
      openReciboModal(id);
    } else if (action === 'copiar-lembrete') {
      const msg = decodeURIComponent(btn.dataset.msg || '');
      if (msg) copyToClipboard(msg, 'Lembrete copiado! Agora é só colar no WhatsApp.');
    } else if (action === 'estornar-venda') {
      const venda = state.vendas.find((v) => v.id === id);
      if (!venda) return;
      const msgConfirm = venda.isTroca
        ? `Estornar a troca de "${venda.pecaNome}" por "${venda.trocaEntradaNome || 'peça do cliente'}"?\nSua peça voltará para o estoque, a peça recebida será removida do estoque e a volta será estornada do caixa.`
        : `Estornar a venda de "${venda.pecaNome}" (${venda.quantidade}x)?\nA peça voltará para o estoque e o valor será removido do caixa.`;
      if (!confirm(msgConfirm)) return;

      const peca = state.pecas.find((p) => p.id === venda.pecaId);
      if (peca) {
        peca.quantidadeAtual = (Number(peca.quantidadeAtual) || 0) + (Number(venda.quantidade) || 0);
      }
      if (venda.isTroca && venda.trocaEntradaPecaId) {
        state.pecas = state.pecas.filter((p) => p.id !== venda.trocaEntradaPecaId);
      }
      state.vendas = state.vendas.filter((v) => v.id !== id);
      state.caixa = state.caixa.filter((c) => c.referenciaId !== id);
      showToast(venda.isTroca ? 'Troca estornada e estoque restaurado.' : 'Venda estornada e peça devolvida ao estoque.');
      await saveData();
    } else if (action === 'excluir-caixa') {
      if (!confirm('Remover esta movimentação do caixa?')) return;
      state.caixa = state.caixa.filter((c) => c.id !== id);
      showToast('Movimentação removida.');
      await saveData();
    }
  }

  // =========================================================================
  // Exportação CSV (Excel PT-BR) e Backup JSON
  // =========================================================================
  function csvCell(val) {
    if (typeof val === 'number') {
      return val.toFixed(2).replace('.', ',');
    }
    const str = String(val ?? '').replace(/"/g, '""');
    return `"${str}"`;
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportEstoqueCsv() {
    const headers = ['Nome da Peça', 'Código', 'Categoria', 'Tipo', 'Quantidade Atual', 'Valor Pago (R$)', 'Venda Sugerida (R$)', 'Total em Estoque (R$)', 'Fornecedor', 'Data Entrada', 'Observação'];
    const rows = state.pecas.map((p) => [
      p.nome,
      p.codigo || '',
      p.categoria || '',
      p.isKit ? 'PC Montado' : p.tipo === 'unica' ? 'Peça única' : 'Múltipla',
      p.quantidadeAtual,
      Number(p.valorPago) || 0,
      p.valorVendaSugerido !== null && p.valorVendaSugerido !== undefined ? Number(p.valorVendaSugerido) : '',
      (Number(p.quantidadeAtual) || 0) * (Number(p.valorPago) || 0),
      p.fornecedor || '',
      formatDateBR(p.dataEntrada),
      p.observacao || ''
    ]);
    const csv = '\uFEFF' + [headers.map(csvCell).join(';'), ...rows.map((r) => r.map(csvCell).join(';'))].join('\r\n');
    downloadFile(`estoque-pecas-${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Planilha de estoque baixada!', 'success');
  }

  function exportVendasCsv() {
    const headers = ['Data Venda', 'Peça', 'Código', 'Categoria', 'Quantidade', 'Custo Total (R$)', 'Venda Total (R$)', 'Lucro (R$)', 'Forma de Pagamento', 'Status', 'Cliente', 'Observação'];
    const rows = state.vendas.map((v) => [
      formatDateBR(v.dataVenda),
      v.pecaNome,
      v.pecaCodigo || '',
      v.pecaCategoria || '',
      v.quantidade,
      Number(v.custoTotal) || 0,
      Number(v.vendaTotal) || 0,
      Number(v.lucro) || 0,
      v.formaPagamento || '',
      (() => {
        const { recebido, pendente } = getVendaRecebidoEPendente(v);
        if (pendente > 0.009) return `A receber (${formatMoney(pendente)} / recebeu ${formatMoney(recebido)})`;
        return 'Pago';
      })(),
      v.cliente || '',
      v.isTroca
        ? `[Troca por: ${v.trocaEntradaNome || ''} (${formatMoney(v.trocaEntradaValor)})] ${v.observacao || ''}`.trim()
        : v.observacao || ''
    ]);
    const csv = '\uFEFF' + [headers.map(csvCell).join(';'), ...rows.map((r) => r.map(csvCell).join(';'))].join('\r\n');
    downloadFile(`vendas-pecas-${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Planilha de vendas baixada!', 'success');
  }

  function exportCaixaCsv() {
    const headers = ['Data', 'Tipo', 'Origem', 'Descrição', 'Forma de Pagamento', 'Valor (R$)'];
    const rows = state.caixa.map((c) => [
      formatDateBR(c.data),
      c.tipo === 'entrada' ? 'Entrada' : 'Saída',
      c.origem || '',
      c.descricao || '',
      c.formaPagamento || '',
      c.tipo === 'entrada' ? Number(c.valor) || 0 : -(Number(c.valor) || 0)
    ]);
    const csv = '\uFEFF' + [headers.map(csvCell).join(';'), ...rows.map((r) => r.map(csvCell).join(';'))].join('\r\n');
    downloadFile(`fluxo-caixa-${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Planilha do caixa baixada!', 'success');
  }

  function downloadBackupJson() {
    downloadFile(`backup-controle-pecas-${todayISO()}.json`, JSON.stringify(state, null, 2), 'application/json;charset=utf-8');
    showToast('Backup completo baixado!', 'success');
  }

  function handleRestoreBackup(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed || !Array.isArray(parsed.pecas) || !Array.isArray(parsed.vendas)) {
          throw new Error('Arquivo de backup inválido.');
        }
        if (!confirm(`Restaurar este backup?\nEle contém ${parsed.pecas.length} peça(s) e ${parsed.vendas.length} venda(s). Os dados atuais serão substituídos.`)) {
          return;
        }
        state = normalizeState(parsed);
        await saveData();
        showToast('Backup restaurado com sucesso!', 'success');
      } catch (err) {
        showToast('Erro ao ler o arquivo de backup.', 'error');
      } finally {
        e.target.value = '';
      }
    };
    reader.readAsText(file);
  }

  // =========================================================================
  // Bind de Eventos
  // =========================================================================
  function bindEvents() {
    // Navegação abas
    document.querySelectorAll('.nav-item, .bottom-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Período resumo
    document.querySelectorAll('[data-period-group="resumo"] .period-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        resumoPeriodo = btn.dataset.period;
        document.querySelectorAll('[data-period-group="resumo"] .period-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        renderResumo();
      });
    });

    // Botões de abrir modais
    ['btnNovaPecaSidebar', 'btnNovaPecaMobile', 'btnQuickEntrada', 'btnNovaPecaHeader'].forEach((id) => {
      $(id).addEventListener('click', () => openNovaPecaModal());
    });
    ['btnNovaVendaSidebar', 'btnNovaVendaMobile', 'btnQuickVenda', 'btnNovaVendaHeader'].forEach((id) => {
      $(id).addEventListener('click', () => openNovaVendaModal());
    });
    ['btnQuickCaixa', 'btnNovaMovCaixa'].forEach((id) => {
      $(id).addEventListener('click', openMovCaixaModal);
    });
    ['btnMaquininhaSidebar', 'btnQuickMaquininha'].forEach((id) => {
      $(id).addEventListener('click', () => openMaquininhaModal());
    });
    $('btnSimularCartaoNaVenda').addEventListener('click', () => {
      const totalAtual = getVendaTotalAtual();
      openMaquininhaModal(totalAtual > 0 ? totalAtual : null);
    });

    // Recibo (WhatsApp e Imprimir/PDF)
    $('btnCopiarReciboWpp').addEventListener('click', () => {
      const v = state.vendas.find((item) => item.id === currentReceiptVendaId);
      if (v) copyToClipboard(buildReceiptWhatsApp(v), 'Recibo copiado! Cole no WhatsApp do cliente.');
    });
    $('btnImprimirRecibo').addEventListener('click', printReceiptPdf);

    // Notas Fiscais
    $('btnNovaNotaHeader').addEventListener('click', () => openNotaModal());
    $('formNota').addEventListener('submit', handleSalvarNota);
    $('notaPecaSelect').addEventListener('change', () => {
      const p = state.pecas.find((item) => item.id === $('notaPecaSelect').value);
      if (p) {
        if (!$('notaDescricao').value.trim()) $('notaDescricao').value = p.nome;
        if (!$('notaLoja').value.trim() && p.fornecedor) $('notaLoja').value = p.fornecedor;
        if (p.dataEntrada) $('notaDataCompra').value = p.dataEntrada;
      }
    });
    $('notaArquivoInput').addEventListener('change', handleNotaFileSelected);
    $('btnRemoverArquivoNota').addEventListener('click', () => {
      draftNotaFile = null;
      draftNotaClienteUrl = null;
      updateDraftNotaFileUI();
      showToast('Anexo removido.');
    });
    $('btnRemoverCopiaCliente').addEventListener('click', () => {
      draftNotaClienteUrl = null;
      updateDraftNotaFileUI();
      showToast('Cópia p/ cliente removida.');
    });
    $('btnAbrirTarjaDoForm').addEventListener('click', () => {
      if (!draftNotaFile) return;
      openTarjaEditor({ mode: 'draft', dataUrl: draftNotaFile.dataUrl, mimeType: draftNotaFile.type });
    });
    $('btnTarjarNotaAberta').addEventListener('click', () => {
      const nota = state.notasFiscais.find((n) => n.id === currentViewerNotaId);
      if (nota && nota.arquivoDataUrl) {
        closeModal('modalVerNota');
        openTarjaEditor({ mode: 'saved', notaId: nota.id, dataUrl: nota.arquivoDataUrl, mimeType: nota.arquivoTipo });
      }
    });
    $('btnAddNotaDiretoPc').addEventListener('click', () => {
      if (!currentNotasPcContext) return;
      openNotaModal(null, { pecaId: currentNotasPcContext.id, descricao: currentNotasPcContext.nome });
    });
    $('btnCopiarNotasPcWpp').addEventListener('click', () => {
      const txt = buildNotasPcResumoCliente();
      if (!txt) {
        showToast('Anexe pelo menos 1 nota fiscal antes de copiar o resumo.', 'error');
        return;
      }
      copyToClipboard(txt, 'Resumo de garantias de fábrica copiado p/ WhatsApp!');
    });

    // Eventos do Editor de Tarja Preta (mouse + toque no celular)
    const tarjaCanvas = $('tarjaCanvas');
    tarjaCanvas.addEventListener('pointerdown', (e) => {
      if (!redactorContext) return;
      tarjaCanvas.setPointerCapture(e.pointerId);
      const pt = getCanvasCoords(e);
      redactorContext.drawing = true;
      redactorContext.startX = pt.x;
      redactorContext.startY = pt.y;
      redactorContext.curX = pt.x;
      redactorContext.curY = pt.y;
      drawRedactorCanvas();
    });
    tarjaCanvas.addEventListener('pointermove', (e) => {
      if (!redactorContext || !redactorContext.drawing) return;
      const pt = getCanvasCoords(e);
      redactorContext.curX = pt.x;
      redactorContext.curY = pt.y;
      drawRedactorCanvas();
    });
    const finishTarjaStroke = () => {
      if (!redactorContext || !redactorContext.drawing) return;
      redactorContext.drawing = false;
      const x = Math.min(redactorContext.startX, redactorContext.curX);
      const y = Math.min(redactorContext.startY, redactorContext.curY);
      const w = Math.abs(redactorContext.curX - redactorContext.startX);
      const h = Math.abs(redactorContext.curY - redactorContext.startY);
      if (w > 4 && h > 4) {
        redactorContext.rects.push({ x, y, w, h, color: redactorContext.color || '#ffffff' });
      }
      drawRedactorCanvas(true);
    };
    tarjaCanvas.addEventListener('pointerup', finishTarjaStroke);
    tarjaCanvas.addEventListener('pointercancel', finishTarjaStroke);

    $('tarjaCor').addEventListener('change', (e) => {
      if (!redactorContext) return;
      redactorContext.color = e.target.value || '#ffffff';
    });
    $('btnTarjaZoomIn').addEventListener('click', () => {
      if (!redactorContext) return;
      redactorContext.zoom = Math.min(3.5, Number((redactorContext.zoom + 0.35).toFixed(2)));
      applyRedactorZoom();
    });
    $('btnTarjaZoomOut').addEventListener('click', () => {
      if (!redactorContext) return;
      redactorContext.zoom = Math.max(0.6, Number((redactorContext.zoom - 0.35).toFixed(2)));
      applyRedactorZoom();
    });
    $('btnTarjaZoomReset').addEventListener('click', () => {
      if (!redactorContext) return;
      redactorContext.zoom = 1;
      applyRedactorZoom();
    });

    $('btnTarjaDanfe').addEventListener('click', applyDanfePresetTarjas);
    $('btnTarjaDesfazer').addEventListener('click', () => {
      if (!redactorContext || redactorContext.rects.length === 0) return;
      redactorContext.rects.pop();
      drawRedactorCanvas();
    });
    $('btnTarjaLimpar').addEventListener('click', () => {
      if (!redactorContext) return;
      redactorContext.rects = [];
      drawRedactorCanvas();
    });
    $('btnBaixarTarjada').addEventListener('click', () => {
      const url = exportRedactedDataUrl();
      if (!url) return;
      const a = document.createElement('a');
      a.href = url;
      a.download = `nota-cliente-garantia-${todayISO()}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast('Cópia com dados ocultos baixada!', 'success');
    });
    $('btnSalvarTarjada').addEventListener('click', async () => {
      const url = exportRedactedDataUrl();
      if (!url || !redactorContext) return;
      if (redactorContext.mode === 'draft') {
        draftNotaClienteUrl = url;
        updateDraftNotaFileUI();
        closeModal('modalTarjaNota');
        showToast('🛡️ Cópia p/ Cliente salva! Agora clique em "Salvar Nota Fiscal".', 'success');
      } else if (redactorContext.mode === 'saved' && redactorContext.notaId) {
        const nota = state.notasFiscais.find((n) => n.id === redactorContext.notaId);
        if (nota) {
          nota.arquivoClienteDataUrl = url;
          closeModal('modalTarjaNota');
          showToast('🛡️ Cópia p/ Cliente salva na nuvem!', 'success');
          await saveData();
          if (currentNotasPcContext && !$('modalNotasPc').hidden) {
            renderNotasPcModalContent();
          }
        }
      }
    });

    ['buscaNota', 'filtroLojaNota', 'filtroTipoNota'].forEach((id) => {
      $(id).addEventListener('input', renderNotas);
      $(id).addEventListener('change', renderNotas);
    });

    // Maquininha de Cartão
    ['maqValorBase', 'maqModo'].forEach((id) => {
      $(id).addEventListener('input', () => renderMaquininhaTabela(true));
      $(id).addEventListener('change', () => renderMaquininhaTabela(true));
    });
    $('maqTabelaBody').addEventListener('input', () => renderMaquininhaTabela(true));
    $('btnSalvarTaxasMaq').addEventListener('click', async () => {
      state.config.taxasCartao = getTaxasAtuaisMaq();
      await saveData();
      showToast('Taxas da maquininha salvas!', 'success');
    });
    $('btnCopiarSimulacaoWpp').addEventListener('click', () => {
      copyToClipboard(buildSimulacaoWhatsApp(), 'Simulação de parcelas copiada p/ WhatsApp!');
    });
    ['btnMontarPcSidebar', 'btnQuickMontarPc', 'btnMontarPcHeader'].forEach((id) => {
      $(id).addEventListener('click', () => openMontarPcModal());
    });
    ['btnComprarPcSidebar', 'btnQuickComprarPc', 'btnComprarPcHeader'].forEach((id) => {
      $(id).addEventListener('click', openComprarPcModal);
    });
    ['btnNovaTrocaSidebar', 'btnQuickTroca', 'btnNovaTrocaHeader'].forEach((id) => {
      $(id).addEventListener('click', () => openNovaTrocaModal());
    });
    ['btnToggleThemeSidebar', 'btnToggleThemeConfig'].forEach((id) => {
      $(id).addEventListener('click', toggleTheme);
    });

    // Eventos do Modal Anúncio (OLX / Facebook)
    $('formAnuncio').addEventListener('submit', handleSalvarAnuncio);
    ['adEstilo', 'adCondicao', 'adOptTeste', 'adOptTroca', 'adOptCartao', 'adOptEntrega'].forEach((id) => {
      $(id).addEventListener('change', refreshSmartAdPreview);
    });
    $('btnGerarAdIA').addEventListener('click', handleGerarAdComIA);
    $('btnCopiarAdTitulo').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('adTitulo').value);
        showToast('Título copiado!', 'success');
      } catch {
        $('adTitulo').select();
        document.execCommand('copy');
        showToast('Título copiado!', 'success');
      }
    });
    $('btnCopiarAdDescricao').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('adDescricao').value);
        showToast('Descrição copiada! Agora é só colar na OLX ou Facebook.', 'success');
      } catch {
        $('adDescricao').select();
        document.execCommand('copy');
        showToast('Descrição copiada!', 'success');
      }
    });
    $('btnPesquisarPrecoAdOlx').addEventListener('click', () => {
      const peca = state.pecas.find((p) => p.id === $('adPecaId').value);
      openExternalSearch('olx', peca ? peca.nome : $('adTitulo').value, peca ? peca.categoria : '');
    });
    $('btnPesquisarPrecoAdFb').addEventListener('click', () => {
      const peca = state.pecas.find((p) => p.id === $('adPecaId').value);
      openExternalSearch('fb', peca ? peca.nome : $('adTitulo').value, peca ? peca.categoria : '');
    });

    // Eventos do Modal Comprar PC Completo
    $('formComprarPc').addEventListener('submit', handleSalvarCompraPc);
    $('compraPcValorTotal').addEventListener('input', recalcCompraPc);
    $('compraPcDescontarCaixa').addEventListener('change', (e) => {
      $('campoCompraPcFormaPgto').hidden = !e.target.checked;
    });
    $('btnAddPecaCompraPc').addEventListener('click', () => addCompraPcRow('', '', ''));
    $('compraPcList').addEventListener('input', recalcCompraPc);
    $('compraPcList').addEventListener('click', (e) => {
      const rem = e.target.closest('.cpc-rem');
      if (rem) {
        rem.closest('.compra-pc-row').remove();
        recalcCompraPc();
        return;
      }
      const searchBtn = e.target.closest('.cpc-search');
      if (searchBtn) {
        const row = searchBtn.closest('.compra-pc-row');
        const nome = row.querySelector('.cpc-nome').value.trim();
        const cat = row.querySelector('.cpc-cat').value.trim();
        openExternalSearch(searchBtn.dataset.site, nome || cat, cat);
      }
    });

    // Eventos do Modal Troca de Peça
    $('formTroca').addEventListener('submit', handleSalvarTroca);
    $('trocaPecaSaidaId').addEventListener('change', onTrocaPecaChange);
    $('trocaTipoVolta').addEventListener('change', syncTrocaVoltaFields);
    ['trocaQtdSaida', 'trocaEntradaValor', 'trocaValorVolta'].forEach((id) => {
      $(id).addEventListener('input', updateTrocaPreview);
    });

    // Eventos do Modal Montar PC
    $('formMontarPc').addEventListener('submit', handleSalvarMontarPc);
    $('pcBuscaPeca').addEventListener('input', renderPcPickerList);
    ['pcCustoExtra', 'pcValorVendaSugerido'].forEach((id) => {
      $(id).addEventListener('input', updateMontarPcPreview);
    });
    $('pcPickerList').addEventListener('change', (e) => {
      const check = e.target.closest('[data-pc-check]');
      if (check) {
        const id = check.dataset.pcCheck;
        if (check.checked) {
          selectedPcParts.set(id, 1);
        } else {
          selectedPcParts.delete(id);
        }
        renderPcPickerList();
        updateMontarPcPreview();
        return;
      }
      const qtyInput = e.target.closest('[data-pc-qty]');
      if (qtyInput) {
        const id = qtyInput.dataset.pcQty;
        const max = parseInt(qtyInput.max, 10) || 1;
        const val = Math.min(max, Math.max(1, parseInt(qtyInput.value, 10) || 1));
        qtyInput.value = val;
        if (selectedPcParts.has(id)) {
          selectedPcParts.set(id, val);
          updateMontarPcPreview();
        }
      }
    });

    // Fechar modais
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) bg.hidden = true;
      });
    });

    // Forms
    $('formPeca').addEventListener('submit', handleSalvarPeca);
    $('pecaTipo').addEventListener('change', () => {
      syncPecaTipoFields();
      updatePecaPreview();
    });
    ['pecaQtd', 'pecaValorPago', 'pecaValorVendaSugerido'].forEach((id) => {
      $(id).addEventListener('input', updatePecaPreview);
    });
    $('pecaDescontarCaixa').addEventListener('change', (e) => {
      $('campoFormaPgtoCompra').hidden = !e.target.checked;
    });

    $('formRepor').addEventListener('submit', handleReporEstoque);
    $('reporDescontarCaixa').addEventListener('change', (e) => {
      $('campoReporFormaPgto').hidden = !e.target.checked;
    });

    $('formVenda').addEventListener('submit', handleSalvarVenda);
    $('vendaPecaId').addEventListener('change', onVendaPecaChange);
    $('vendaFormaPgto').addEventListener('change', syncVendaParcelasUI);
    $('vendaEntradaValor').addEventListener('input', autoAdjustSingleParcela);
    $('btnAddParcela').addEventListener('click', () => {
      const total = getVendaTotalAtual();
      const entrada = Math.max(0, parseFloat($('vendaEntradaValor').value) || 0);
      const jaAlocado = readParcelasEditor().reduce((s, p) => s + p.valor, 0);
      const restante = Math.max(0, Number((total - entrada - jaAlocado).toFixed(2)));
      addParcelaEditorRow(restante > 0 ? restante : '');
    });
    $('vendaParcelasList').addEventListener('input', updateVendaParcelasResumo);
    $('vendaParcelasList').addEventListener('click', (e) => {
      const rem = e.target.closest('.btn-rem-parcela');
      if (!rem) return;
      rem.closest('.parcela-edit-row').remove();
      updateVendaParcelasResumo();
    });
    ['vendaQtd', 'vendaValorUnit'].forEach((id) => {
      $(id).addEventListener('input', updateVendaPreview);
    });
    $('formReceber').addEventListener('submit', handleConfirmarRecebimento);

    $('formCaixa').addEventListener('submit', handleSalvarCaixa);

    $('formConfig').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.config.nomeNegocio = $('cfgNomeNegocio').value.trim() || 'Controle de Peças';
      state.config.estadoOlx = $('cfgEstadoOlx').value || '';
      state.config.geminiApiKey = $('cfgGeminiKey').value.trim();
      await saveData();
      showToast('Configurações salvas!', 'success');
    });

    // Filtros
    ['buscaPeca', 'filtroCategoria', 'filtroTipo', 'filtroStatusEstoque'].forEach((id) => {
      $(id).addEventListener('input', renderEstoque);
      $(id).addEventListener('change', renderEstoque);
    });
    ['buscaVenda', 'filtroPeriodoVenda', 'filtroPgtoVenda'].forEach((id) => {
      $(id).addEventListener('input', renderVendas);
      $(id).addEventListener('change', renderVendas);
    });
    ['buscaCaixa', 'filtroPeriodoCaixa', 'filtroTipoCaixa'].forEach((id) => {
      $(id).addEventListener('input', renderCaixa);
      $(id).addEventListener('change', renderCaixa);
    });

    // Delegação de ações nos cards
    document.addEventListener('click', handleActionClick);

    // Exportar / Backup / Copiar URL
    $('btnExportarEstoqueCsv').addEventListener('click', exportEstoqueCsv);
    $('btnExportarVendasCsv').addEventListener('click', exportVendasCsv);
    $('btnExportarCaixaCsv').addEventListener('click', exportCaixaCsv);
    $('btnBaixarBackup').addEventListener('click', downloadBackupJson);
    $('inputRestaurarBackup').addEventListener('change', handleRestoreBackup);
    $('btnCopiarUrl').addEventListener('click', async () => {
      const txt = $('urlCelular').textContent;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Endereço copiado!', 'success');
      } catch {
        prompt('Copie o endereço para abrir no celular:', txt);
      }
    });

    // Recarrega dados quando usuário voltar para a aba (útil usando PC + celular juntos)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!isCloudConfigured || currentUser) {
          loadData(true);
        }
      }
    });

    // Eventos da tela de Login (Modo Nuvem / Supabase)
    document.querySelectorAll('.auth-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        authMode = tab.dataset.authMode;
        document.querySelectorAll('.auth-tab').forEach((t) => t.classList.toggle('active', t === tab));
        $('btnAuthSubmit').textContent = authMode === 'login' ? 'Entrar' : 'Criar conta';
        $('authPassword').autocomplete = authMode === 'login' ? 'current-password' : 'new-password';
        hideAuthMsg();
      });
    });

    $('formAuth').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!supabaseClient) return;
      hideAuthMsg();

      const email = $('authEmail').value.trim();
      const password = $('authPassword').value;
      const btn = $('btnAuthSubmit');
      btn.disabled = true;
      btn.textContent = authMode === 'login' ? 'Entrando...' : 'Criando conta...';

      try {
        if (authMode === 'login') {
          const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
          if (error) throw error;
        } else {
          const { data, error } = await supabaseClient.auth.signUp({ email, password });
          if (error) throw error;
          if (!data.session) {
            showAuthMsg('Conta criada! Verifique seu e-mail para confirmar e depois faça login.', 'success');
          }
        }
      } catch (err) {
        showAuthMsg(translateAuthError(err.message), 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = authMode === 'login' ? 'Entrar' : 'Criar conta';
      }
    });

    $('btnSyncNow').addEventListener('click', async () => {
      await loadDataFromCloud(false);
      showToast('Dados sincronizados com a nuvem!', 'success');
    });

    $('btnLogout').addEventListener('click', async () => {
      if (!supabaseClient) return;
      if (!confirm('Deseja sair da sua conta neste aparelho?')) return;
      await supabaseClient.auth.signOut();
      currentUser = null;
      state = normalizeState({});
      localStorage.removeItem(STORAGE_KEY);
      showAuthScreen();
      showToast('Você saiu da conta.');
    });
  }

  async function initCloudMode() {
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      showToast('Biblioteca do Supabase não carregou. Verifique a conexão com a internet.', 'error');
      showAppShell();
      loadData();
      return;
    }

    supabaseClient = window.supabase.createClient(supaCfg.url.trim(), supaCfg.anonKey.trim());

    const applySession = async (session) => {
      if (session && session.user) {
        currentUser = session.user;
        $('cardContaNuvem').hidden = false;
        $('cloudUserEmail').textContent = currentUser.email || '';
        showAppShell();
        await loadDataFromCloud(false);
      } else {
        currentUser = null;
        $('cardContaNuvem').hidden = true;
        showAuthScreen();
      }
    };

    const { data } = await supabaseClient.auth.getSession();
    await applySession(data.session);

    supabaseClient.auth.onAuthStateChange((_event, session) => {
      applySession(session);
    });
  }

  // Inicialização
  applyTheme(localStorage.getItem(THEME_KEY) || 'dark');
  bindEvents();
  loadServerInfo();
  if (isCloudConfigured) {
    initCloudMode();
  } else {
    showAppShell();
    loadData();
  }
})();
