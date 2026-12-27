// 6 款小狗皮肤定义与解锁规则（按战绩解锁）
export const SKINS = [
  {
    id: 'ct_default', name: '小鸡毛警长', short: '小鸡毛', tag: '警 CT', faction: 'CT',
    unlockText: '默认解锁', unlockKey: null,
    fur: 0xffd482, dark: 0xf7ba64, cream: 0xfff4dc, hat: 'police', hatColor: 0x2e6fe6, hatDark: 0x1c4cb5,
    goggle: 0x9fe4ff, outfit: 'police', outfitColor: 0x2857c4, gunColor: 0x4db8ff, gunAccent: 0xffd84d, gunKind: 'water',
    sleeve: 0x2e6fe6, ring: 0x3b82f6, desc: '蓝色警帽+红项圈 泡泡水枪',
  },
  {
    id: 't_default', name: '小白冲锋队', short: '小白', tag: '匪 T', faction: 'T',
    unlockText: '默认解锁', unlockKey: null,
    fur: 0xfafbfd, dark: 0xdfe4ee, cream: 0xffffff, hat: 'headband', hatColor: 0xe8433f, hatDark: 0xb82d2c,
    goggle: 0xffffff, outfit: 'bandana', outfitColor: 0xe8433f, gunColor: 0xff6b5e, gunAccent: 0xffe066, gunKind: 'ball',
    sleeve: 0xe8433f, ring: 0xef4444, desc: '红色头带 毛球发射器',
  },
  {
    id: 'custard', name: '奶黄工兵', short: '奶黄', tag: '工兵', faction: 'ANY',
    unlockText: '拆包', unlockKey: 'defuses', unlockNeed: 1,
    fur: 0xffdf8e, dark: 0xf0c25a, cream: 0xfff7e2, hat: 'hardhat', hatColor: 0xffc928, hatDark: 0xe39c12,
    goggle: 0xffffff, outfit: 'stripes', outfitColor: 0xff8a3d, gunColor: 0xffb02e, gunAccent: 0xffffff, gunKind: 'water',
    sleeve: 0xff8a3d, ring: 0xf59e0b, desc: '黄色安全帽 橙色工兵背心',
  },
  {
    id: 'strawberry', name: '草莓特警', short: '草莓', tag: '特警', faction: 'ANY',
    unlockText: '胜场', unlockKey: 'wins', unlockNeed: 2,
    fur: 0xffb9d0, dark: 0xff93b7, cream: 0xfff1f6, hat: 'strawberry', hatColor: 0xff5f93, hatDark: 0xd93f74,
    goggle: 0xffa6c8, outfit: 'collar', outfitColor: 0xff5f93, gunColor: 0xff84b4, gunAccent: 0xffffff, gunKind: 'water',
    sleeve: 0xff5f93, ring: 0xff5f93, desc: '粉色大护目镜 草莓贝雷帽',
  },
  {
    id: 'neon', name: '霓虹狙击', short: '霓虹', tag: '狙击', faction: 'ANY',
    unlockText: '爆头', unlockKey: 'heads', unlockNeed: 3,
    fur: 0x8f7dff, dark: 0x6a55e8, cream: 0xe4ddff, hat: 'neon', hatColor: 0x2a2358, hatDark: 0x3a2f8f,
    goggle: 0x2ff3ff, outfit: 'neon', outfitColor: 0x2ff3ff, gunColor: 0x2ff3ff, gunAccent: 0xff4fd8, gunKind: 'sniper',
    sleeve: 0x3a2f8f, ring: 0x22d3ee, desc: '青紫潮酷护目镜 霓虹长管狙击',
  },
  {
    id: 'golden', name: '黄金MVP', short: '黄金', tag: 'MVP', faction: 'ANY',
    unlockText: '送回金骨', unlockKey: 'bones', unlockNeed: 1,
    fur: 0xffd35c, dark: 0xf0b53a, cream: 0xfff4d2, hat: 'crown', hatColor: 0xffcf33, hatDark: 0xe0a90f,
    goggle: 0xffffff, outfit: 'cape', outfitColor: 0xe63946, gunColor: 0xffc83a, gunAccent: 0xffffff, gunKind: 'water',
    sleeve: 0xe63946, ring: 0xfacc15, desc: '金冠+红披风 MVP 队长',
  },
];

const SKIN_MAP = {};
for (const s of SKINS) SKIN_MAP[s.id] = s;

export function getSkin(id) {
  return SKIN_MAP[id] || SKINS[0];
}

export function skinsForFaction(faction) {
  return SKINS.filter((s) => s.faction === 'ANY' || s.faction === faction);
}

export function defaultSkinFor(faction) {
  return faction === 'T' ? 't_default' : 'ct_default';
}

export function isSkinUnlocked(skin, archive) {
  if (skin.faction !== 'ANY' || !skin.unlockKey) return true;
  if (!archive) return false;
  if ((Number(archive[skin.unlockKey]) || 0) >= skin.unlockNeed) return true;
  if (skin.altKey && (Number(archive[skin.altKey]) || 0) >= skin.altNeed) return true;
  return false;
}

export function skinProgressText(skin, archive) {
  if (skin.faction !== 'ANY' || !skin.unlockKey) return '默认解锁';
  if (isSkinUnlocked(skin, archive)) return '已解锁';
  const cur = Number(archive ? archive[skin.unlockKey] : 0) || 0;
  return skin.unlockText + '（' + Math.min(cur, skin.unlockNeed) + '/' + skin.unlockNeed + '）';
}
