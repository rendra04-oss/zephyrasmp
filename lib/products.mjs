import * as S from './store.mjs';
import { cfg } from './boot.mjs';

/* Rank awal. Harga contoh hanya dipasang saat mode simulasi dan ditandai demo: tidak bisa dijual sungguhan sebelum diedit di admin. */
function seed() {
  const demo = cfg().gateway === 'sim' && cfg().seedDemo;
  const rows = [
    ['nova', 'Nova', 10000, ['1 Vault', '5 Sethome', '5 Listing Lelang', 'Bonus +Rp50.000 uang server', '/feed', '/near', '/workbench', '/grindstone', '/loom', 'Termasuk semua benefit Member']],
    ['aether', 'Aether', 30000, ['3 Vault', '8 Sethome', '5 Listing Lelang', 'Bonus +Rp150.000 uang server', '/anvil', '/enderchest', '/smithingtable', '/beezooka', 'Termasuk semua benefit Nova & Member']],
    ['celestial', 'Celestial', 60000, ['5 Vault', '12 Sethome', '10 Listing Lelang', 'Bonus +Rp300.000 uang server', '/heal', '/pweather', '/nick', 'Nick berwarna', 'Nick RGB', 'Nick karakter khusus', 'Termasuk semua benefit Aether, Nova & Member']],
    ['nebula', 'Nebula', 100000, ['15 Vault', '20 Sethome', '10 Listing Lelang', 'Bonus +Rp500.000 uang server', '/fly', 'Fly Safelogin', '/lightning', '/repair', '/tp', 'Termasuk semua benefit Celestial, Aether, Nova & Member']],
    ['galaxy', 'Galaxy', 130000, ['27 Vault', 'Sethome tak terbatas (∞)', '10 Listing Lelang', 'Bonus +Rp800.000 uang server', '/god', '/burn', '/ptime', '/repair all', 'Termasuk semua benefit Nebula, Celestial, Aether, Nova & Member']],
  ];
  return {
    list: rows.map(([key, name, price, benefits], i) => ({
      key, category: 'rank', name, price, benefits, commands: 'lp user {player} parent set {key}',
      active: 1, demo: demo ? 1 : 0, sort: i + 1,
    })),
  };
}

export async function productsDoc() {
  const r = await S.get('products');
  if (r) {
    // data lama dari mode simulasi: harganya sama dengan poster, jadi lepas tanda "demo" begitu pindah ke mode sungguhan
    if (cfg().gateway !== 'sim' && r.v.list.some((p) => p.demo)) {
      await S.mutate('products', (d) => ({ doc: { list: d.list.map((p) => (p.demo ? { ...p, demo: 0, active: 1 } : p)) } }));
      return (await S.get('products')).v;
    }
    return r.v;
  }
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
