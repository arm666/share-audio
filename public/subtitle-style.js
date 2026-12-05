// Subtitle appearance: font, size, weight, text/background/edge colors and
// their transparency. Saved in localStorage and applied through video::cue.

const SUB_DEFAULTS = {
  font: 'system',
  size: 100,          // % of the browser's default cue size (which scales with the video)
  bold: false,
  color: '#ffffff', colorA: 100,
  bg: '#000000', bgA: 65,
  edge: 'none',
  edgeColor: '#000000', edgeA: 100,
};

const SUB_FONTS = {
  system: ['System', '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'],
  helvetica: ['Helvetica', '"Helvetica Neue", Helvetica, Arial, sans-serif'],
  arial: ['Arial', 'Arial, Helvetica, sans-serif'],
  verdana: ['Verdana', 'Verdana, Geneva, sans-serif'],
  trebuchet: ['Trebuchet', '"Trebuchet MS", sans-serif'],
  rounded: ['Rounded', 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", sans-serif'],
  georgia: ['Georgia', 'Georgia, serif'],
  times: ['Times', '"Times New Roman", Times, serif'],
  mono: ['Monospace', 'ui-monospace, Menlo, Consolas, monospace'],
  casual: ['Casual', '"Comic Sans MS", "Chalkboard SE", "Comic Neue", cursive'],
  smallcaps: ['Small caps', '"Copperplate", "Copperplate Gothic Light", serif'],
};

let subStyle = { ...SUB_DEFAULTS };
try { Object.assign(subStyle, JSON.parse(localStorage.getItem((window.STORE_PREFIX || '') + 'subStyle') || '{}')); } catch {}

function rgba(hex, alphaPct) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${(alphaPct / 100).toFixed(2)})`;
}

function edgeShadow(kind, c) {
  switch (kind) {
    case 'shadow': return `0.06em 0.06em 0.12em ${c}, 0.03em 0.03em 0.03em ${c}`;
    case 'outline': return [
      '-0.05em -0.05em', '0.05em -0.05em', '-0.05em 0.05em', '0.05em 0.05em',
      '0 -0.06em', '0 0.06em', '-0.06em 0', '0.06em 0',
    ].map((o) => `${o} 0 ${c}`).join(', ');
    case 'raised': return `0.03em 0.03em 0 ${c}, 0.06em 0.06em 0 ${c}`;
    case 'depressed': return `-0.03em -0.03em 0 ${c}, -0.06em -0.06em 0 ${c}`;
    default: return 'none';
  }
}

function subDeclarations(s) {
  return [
    `font-family: ${(SUB_FONTS[s.font] || SUB_FONTS.system)[1]}`,
    `font-weight: ${s.bold ? 700 : 400}`,
    `color: ${rgba(s.color, s.colorA)}`,
    `background-color: ${rgba(s.bg, s.bgA)}`,
    `text-shadow: ${edgeShadow(s.edge, rgba(s.edgeColor, s.edgeA))}`,
    s.font === 'smallcaps' ? 'font-variant: small-caps' : 'font-variant: normal',
  ].join('; ');
}

function applySubStyle() {
  let tag = document.getElementById('subStyleCss');
  if (!tag) {
    tag = document.createElement('style');
    tag.id = 'subStyleCss';
    document.head.appendChild(tag);
  }
  tag.textContent =
    `video::cue { ${subDeclarations(subStyle)}; font-size: ${subStyle.size / 100}em; }\n` +
    `#spPreview { ${subDeclarations(subStyle)}; font-size: ${Math.round(18 * subStyle.size / 100)}px; }`;
  localStorage.setItem((window.STORE_PREFIX || '') + 'subStyle', JSON.stringify(subStyle));
}

// ---------- Panel ----------
const sp = (id) => document.getElementById(id);

for (const [value, [label]] of Object.entries(SUB_FONTS)) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  o.style.fontFamily = SUB_FONTS[value][1];
  sp('spFont').appendChild(o);
}

function syncPanel() {
  sp('spFont').value = subStyle.font;
  sp('spSize').value = subStyle.size;
  sp('spBold').checked = subStyle.bold;
  sp('spColor').value = subStyle.color;
  sp('spColorA').value = subStyle.colorA;
  sp('spBg').value = subStyle.bg;
  sp('spBgA').value = subStyle.bgA;
  sp('spEdge').value = subStyle.edge;
  sp('spEdgeColor').value = subStyle.edgeColor;
  sp('spEdgeA').value = subStyle.edgeA;
  sp('spSizeOut').textContent = subStyle.size + '%';
  sp('spColorAOut').textContent = subStyle.colorA + '%';
  sp('spBgAOut').textContent = subStyle.bgA + '%';
  sp('spEdgeAOut').textContent = subStyle.edgeA + '%';
  const noEdge = subStyle.edge === 'none';
  sp('spEdgeColor').disabled = sp('spEdgeA').disabled = noEdge;
}

const FIELDS = {
  spFont: ['font', String], spSize: ['size', Number], spBold: ['bold', null],
  spColor: ['color', String], spColorA: ['colorA', Number],
  spBg: ['bg', String], spBgA: ['bgA', Number],
  spEdge: ['edge', String], spEdgeColor: ['edgeColor', String], spEdgeA: ['edgeA', Number],
};
for (const [id, [key, cast]] of Object.entries(FIELDS)) {
  sp(id).addEventListener('input', () => {
    subStyle[key] = cast ? cast(sp(id).value) : sp(id).checked;
    syncPanel();
    applySubStyle();
  });
}

sp('spReset').onclick = () => {
  subStyle = { ...SUB_DEFAULTS };
  syncPanel();
  applySubStyle();
};

function toggleSubPanel(open = sp('subPanel').hidden) {
  sp('subPanel').hidden = !open;
  sp('subStyleBtn').classList.toggle('on', open);
  if (open) syncPanel();
}

sp('subStyleBtn').onclick = (e) => { e.stopPropagation(); toggleSubPanel(); };
sp('spClose').onclick = () => toggleSubPanel(false);
video.addEventListener('click', () => toggleSubPanel(false));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sp('subPanel').hidden) toggleSubPanel(false);
});

syncPanel();
applySubStyle();
