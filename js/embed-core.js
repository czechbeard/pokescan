// Sdílené nastavení „otisku“ obrázku – používá ho appka v telefonu i skript,
// který na GitHubu staví index. Obojí musí počítat úplně stejně.
export const MODEL_ID = 'onnx-community/dinov2-small';
export const MODEL_DTYPE = 'int8';
export const EMBED_SIZE = 384;
export const INPUT_SIZE = 256; // obrázek karty se roztáhne na 256×256 (model si vystřihne střed 224×224)

// Z výstupu modelu (last_hidden_state [1, tokeny, 384]) vezme CLS token a znormalizuje ho.
export function toVector(tensor) {
  const dims = tensor.dims;
  const data = tensor.data;
  const d = dims[dims.length - 1];
  const v = new Float32Array(d);
  for (let i = 0; i < d; i++) v[i] = data[i]; // [0, 0, :] = CLS
  let n = 0;
  for (let i = 0; i < d; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < d; i++) v[i] /= n;
  return v;
}

export function quantize(vec) {
  const q = new Int8Array(vec.length);
  let n = 0;
  for (let i = 0; i < vec.length; i++) n += vec[i] * vec[i];
  n = Math.sqrt(n) || 1;
  // vektor je normalizovaný, složky jsou malé → zesílit, aby se využil rozsah int8
  const k = 127 / Math.max(1e-9, ...Array.from(vec, x => Math.abs(x / n)));
  for (let i = 0; i < vec.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round((vec[i] / n) * k)));
  return q;
}
