import { getAutoDiscoveryConfig } from '../db/auto-discovery.repo';
import { insertProduct, productExists } from '../db/products.repo';
import { discoverByCategory, getSubcategories, DiscoveredProduct } from '../marketplace/mercadolivre/ml-api';
import {
  SHOPEE_CATEGORIES,
  discoverShopeeCategory,
  isShopeeCategory,
  isShopeeConfigured,
} from '../marketplace/shopee/shopee-api';
import { MarketplaceProduct } from '../marketplace/marketplace.interface';
import { generateHeadline } from './headline-generator';
import { tryAttachPoolCoupon } from './coupon-sync';

const POPULAR_CATEGORIES = [
  'MLB1648', // Informática
  'MLB1051', // Celulares e Telefones
  'MLB1000', // Eletrônicos, Áudio e Vídeo
  'MLB1574', // Casa, Móveis e Decoração
  'MLB1276', // Esportes e Fitness
  'MLB1144', // Games
  'MLB1168', // Brinquedos e Hobbies
  'MLB1246', // Beleza e Cuidado Pessoal
  'MLB1196', // Alimentos e Bebidas
  'MLB1039', // Câmeras e Acessórios
];

/** Categorias Shopee consultadas por execução e itens pedidos em cada uma. */
const SHOPEE_BATCH_SIZE = 2;
const SHOPEE_PAGE_LIMIT = 50;
/** Páginas percorridas por categoria antes de voltar à primeira. */
const SHOPEE_MAX_PAGE = 5;

let timer: ReturnType<typeof setInterval> | null = null;
let lastRunCategories: string[] = [];
let categoryRotationIndex = 0;
let shopeeRotationIndex = 0;
const shopeePageByCategory = new Map<string, number>();

async function getSearchPool(baseCategories: string[]): Promise<string[]> {
  const pool: string[] = [];
  for (const catId of baseCategories) {
    pool.push(catId);
    try {
      const subs = await getSubcategories(catId);
      for (const s of subs) {
        pool.push(s.id);
      }
    } catch {}
  }
  return pool.length > 0 ? pool : baseCategories;
}

function fromMercadoLivre(p: DiscoveredProduct): MarketplaceProduct {
  return {
    externalId: p.id,
    marketplace: 'mercadolivre',
    title: p.title,
    price: p.price,
    originalPrice: p.originalPrice,
    currency: 'BRL',
    imageUrl: p.imageUrl,
    productUrl: p.productUrl,
    affiliateUrl: null,
    category: p.category,
    condition: 'new',
    soldQuantity: p.soldQuantity,
    freeShipping: p.freeShipping,
  };
}

function scoreProduct(product: MarketplaceProduct, minDiscount: number): number {
  let score = 0;

  if (product.originalPrice && product.originalPrice > product.price) {
    const discount = ((product.originalPrice - product.price) / product.originalPrice) * 100;
    if (discount < minDiscount) return -1;
    score += discount * 2;
  } else if (minDiscount > 0) {
    return -1;
  }

  const sold = product.soldQuantity || 0;
  if (product.freeShipping) score += 15;
  if (sold > 100) score += 10;
  else if (sold > 10) score += 5;

  return score;
}

function pickRotation(pool: string[], start: number, size: number): { selected: string[]; next: number } {
  if (pool.length === 0) return { selected: [], next: 0 };
  const startIdx = start % pool.length;
  const selected: string[] = [];
  for (let i = 0; i < size && i < pool.length; i++) {
    selected.push(pool[(startIdx + i) % pool.length]);
  }
  return { selected, next: (startIdx + size) % pool.length };
}

async function collectMercadoLivre(mlCategories: string[]): Promise<{ products: MarketplaceProduct[]; searched: string[] }> {
  if (mlCategories.length === 0) return { products: [], searched: [] };

  const pool = await getSearchPool(mlCategories);
  const { selected, next } = pickRotation(pool, categoryRotationIndex, 4);
  categoryRotationIndex = next;

  const products: MarketplaceProduct[] = [];
  for (const catId of selected) {
    try {
      const found = await discoverByCategory(catId, 20);
      products.push(...found.map(fromMercadoLivre));
      console.log(`[AutoDiscovery] ML ${catId}: ${found.length} produtos encontrados`);
    } catch (err: any) {
      console.error(`[AutoDiscovery] Erro na categoria ML ${catId}: ${err?.response?.status || ''} ${err?.message || err}`);
    }
  }
  return { products, searched: selected };
}

async function collectShopee(shopeeCategories: string[]): Promise<{ products: MarketplaceProduct[]; searched: string[] }> {
  if (!isShopeeConfigured()) return { products: [], searched: [] };

  const pool = shopeeCategories.length > 0 ? shopeeCategories : SHOPEE_CATEGORIES.map(c => c.id);
  const { selected, next } = pickRotation(pool, shopeeRotationIndex, SHOPEE_BATCH_SIZE);
  shopeeRotationIndex = next;

  const products: MarketplaceProduct[] = [];
  for (const catId of selected) {
    const page = shopeePageByCategory.get(catId) || 1;
    shopeePageByCategory.set(catId, page >= SHOPEE_MAX_PAGE ? 1 : page + 1);
    try {
      const found = await discoverShopeeCategory(catId, SHOPEE_PAGE_LIMIT, page);
      products.push(...found);
      console.log(`[AutoDiscovery] Shopee ${catId} (pág. ${page}): ${found.length} produtos encontrados`);
    } catch (err: any) {
      console.error(`[AutoDiscovery] Erro na categoria Shopee ${catId}: ${err?.message || err}`);
    }
  }
  return { products, searched: selected };
}

async function runDiscovery(force = false): Promise<number> {
  const config = getAutoDiscoveryConfig();
  if (!config.enabled && !force) return 0;

  console.log('[AutoDiscovery] Iniciando busca automática...');

  const selectedShopee = config.categories.filter(isShopeeCategory);
  const selectedMl = config.categories.filter(c => !isShopeeCategory(c));

  // Sem nenhuma categoria escolhida: usa as populares do ML + todas as da Shopee.
  // Se só categorias Shopee foram escolhidas, o ML não é consultado.
  const mlCategories = config.categories.length === 0 ? POPULAR_CATEGORIES : selectedMl;

  const ml = await collectMercadoLivre(mlCategories);
  const shopee = await collectShopee(selectedShopee);
  const allProducts = [...ml.products, ...shopee.products];

  let filtered = allProducts
    .map(p => ({ product: p, score: scoreProduct(p, config.minDiscount) }))
    .filter(s => s.score >= 0);

  if (config.freeShippingOnly) {
    // A API de afiliados da Shopee não informa frete; o filtro vale só para o ML.
    filtered = filtered.filter(s => s.product.marketplace !== 'mercadolivre' || s.product.freeShipping);
  }

  if (config.maxPrice) {
    filtered = filtered.filter(s => s.product.price <= config.maxPrice!);
  }

  filtered.sort((a, b) => b.score - a.score);

  let added = 0;
  for (const { product } of filtered) {
    if (added >= config.maxProductsPerRun) break;
    if (!product.price || !product.productUrl) continue;
    if (productExists(product.externalId, product.marketplace)) continue;

    const discount = product.originalPrice && product.originalPrice > product.price
      ? Math.round(((product.originalPrice - product.price) / product.originalPrice) * 100)
      : null;

    const headline = await generateHeadline(product.title, product.category);

    const productId = insertProduct({
      ...product,
      headline,
      couponCode: null,
      source: 'auto',
      discountPercent: discount,
    });
    await tryAttachPoolCoupon(productId, product.marketplace, product.category).catch(() => {});
    added++;
  }

  lastRunCategories = [...ml.searched, ...shopee.searched];
  console.log(`[AutoDiscovery] ${added} produtos adicionados à fila (de ${allProducts.length} analisados).`);
  return added;
}

export function startAutoDiscovery(): void {
  stopAutoDiscovery();

  const config = getAutoDiscoveryConfig();
  if (!config.enabled) {
    console.log('[AutoDiscovery] Desabilitado.');
    return;
  }

  const intervalMs = config.intervalMinutes * 60 * 1000;

  console.log(`[AutoDiscovery] Ativado. Intervalo: ${config.intervalMinutes}min`);

  runDiscovery().catch(err => console.error('[AutoDiscovery] Erro na execução inicial:', err));

  timer = setInterval(() => {
    runDiscovery().catch(err => console.error('[AutoDiscovery] Erro:', err));
  }, intervalMs);
}

export function stopAutoDiscovery(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function restartAutoDiscovery(): void {
  stopAutoDiscovery();
  startAutoDiscovery();
}

export async function runDiscoveryNow(): Promise<number> {
  return runDiscovery(true);
}

export function getAutoDiscoveryStatus(): {
  running: boolean;
  lastCategories: string[];
} {
  const config = getAutoDiscoveryConfig();
  return {
    running: config.enabled && timer !== null,
    lastCategories: lastRunCategories,
  };
}
