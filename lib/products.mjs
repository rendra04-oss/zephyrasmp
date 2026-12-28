import * as S from './store.mjs';
import { cfg } from './boot.mjs';

/* Rank awal. Harga contoh hanya dipasang saat mode simulasi dan ditandai demo: tidak bisa dijual sungguhan sebelum diedit di admin. */
function seed() {
  const demo = cfg().gateway === 'sim' && cfg().seedDemo;
  const rows = [['nova', 'Nova', 10000], ['aether', 'Aether', 25000], ['celestial', 'Celestial', 50000], ['nebula', 'Nebula', 100000], ['galaxy', 'Galaxy', 200000]];
  return {
    list: rows.map(([key, name, price], i) => ({
      key, category: 'rank', name, price: demo ? price : 0, benefits: [], commands: 'lp user {player} parent set {key}',
      active: demo ? 1 : 0, demo: demo ? 1 : 0, sort: i + 1,
    })),
  };
}

export async function productsDoc() {
  const r = await S.get('products');
  if (r) return r.v;
  await S.put('products', seed(), { ifNew: true });
  return (await S.get('products')).v;
}

export async function productList(activeOnly = false) {
  const d = await productsDoc();
  const l = d.list.slice().sort((a, b) => a.sort - b.sort);
  return activeOnly ? l.filter((p) => p.active) : l;
}

export async function productGet(key) {
  return (await productsDoc()).list.find((p) => p.key === key) || null;
}

/* Bisa dijual hanya kalau aktif, berharga, dan bukan harga contoh di mode sungguhan */
export function productSellable(p) {
  if (!p.active || p.price <= 0) return false;
  if (p.demo && cfg().gateway !== 'sim') return false;
  return true;
}

/* Ubah daftar produk dengan aman. fn(list) mengembalikan { list, out } */
export async function productsMutate(fn) {
  await productsDoc();
  return S.mutate('products', (d) => {
    const r = fn(d.list);
    if (!r || !r.list) return { out: r && r.out };
    return { doc: { list: r.list }, out: r.out };
  });
}
