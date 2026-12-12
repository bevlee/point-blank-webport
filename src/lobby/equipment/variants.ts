// [RECRIADO] One gun per weapon family. The original shop sold many copies of each gun (Silver, Gold, Ext., event
// editions...), most with bigger magazines or extra damage. Here only the base gun is sold. Every other copy keeps its
// own model and art but fires with its base's stats, and a Silver and Gold copy per family is a cosmetic skin.
//
// Families: same class, fire sound and pef source folder among the shop's sold items (system_shop, weapons.json). The
// base is the earliest plain stock item of the family. Families whose base is itself a named edition (no plain item
// exists, e.g. Kriss S.V Mech) are listed as they came out of that rule: review them by hand.
// Throwables (groups 4 and 5) are not in this table.
//
// [base, [variants], silver skin or 0, gold skin or 0]
const FAMILIES: readonly (readonly [number, readonly number[], number, number])[] = [
  [103001, [103018, 103019, 103020, 103026, 103030, 103056, 103066, 103073, 103117], 103019, 0], // SG 550 Ext. · Silver SG 550 Sl.
  [103002, [103009, 103017, 103025, 103054, 103072, 103076, 103078, 103119, 103122, 103124], 103017, 103009], // AK-47 Ext. · Silver AK-47 Sl. · Gold AK-47 G.
  [103003, [103021, 103022, 103055, 103079, 103081, 103098, 103121], 103021, 0], // M4A1 Ext. · Silver M4A1 Sl.
  [103005, [103032, 103046, 103077, 103116], 103032, 0], // F2000 Ext. · Silver F2000 Sl.
  [103013, [103027, 103029, 103031, 103034, 103038, 103146, 103229], 103029, 0], // G36C Ext. · Silver G36C Sl.
  [103015, [103033, 103039, 103041, 103074, 103092, 103101, 103126, 103252], 0, 0], // AK SOPMOD
  [103036, [103028, 103037, 103048, 103071, 103089, 103093, 103106, 103107, 103111, 103112, 103120, 103130, 103131, 103147, 103148, 103155, 103163, 103178, 103181, 103183, 103184, 103188, 103189], 0, 103037], // AUG A3 · Gold AUG A3 G
  [103049, [103050, 103052, 103064, 103087, 103090, 103100, 103105], 103087, 103064], // FAMAS G2 · Silver Famas G2 Sl · Gold FAMAS G2 Commando G
  [103053, [103156], 0, 103156], // SS2-V4  Para Sniper · Gold Pindad_SS2_V4_Gold_GW
  [103057, [103209], 0, 0], // Vz. 52
  [103094, [103170, 103175], 0, 103170], // SCAR-L Carbine · Gold SCAR-L Carbine G.
  [103095, [103176], 0, 0], // SCAR-L Recon
  [103096, [103218], 0, 0], // SCAR-L F.C
  [103109, [103104, 103110, 103128, 103142, 103144, 103149, 103158, 103159, 103160, 103164, 103165, 103171, 103173, 103180, 103186, 103192, 103199, 103200, 103201, 103202, 103203, 103204, 103206, 103234, 103235, 103250], 0, 0], // AUG A3 TW1st
  [103115, [103167], 0, 103167], // AN-94 · Gold AN-94 G.
  [103123, [103150, 103162, 103169, 103182], 0, 103169], // TAR-21 · Gold TAR-21 G.
  [103153, [103154, 103166, 103185], 0, 103154], // SC-2010 · Gold SC-2010 G.
  [103174, [103177], 0, 103177], // XM8 · Gold XM8 GOLD
  [103223, [103239], 0, 103239], // M14 EBR · Gold M14 EBR G.
  [103225, [103221], 0, 103221], // AK SOPMOD Medical · Gold AK Sopmod G
  [104001, [104007, 104014, 104015, 104024, 104041, 104063, 104067, 104100], 104014, 104007], // MP5K Ext. · Silver MP5K Sl. · Gold MP5K G.
  [104002, [104009, 104016, 104025, 104057, 104062, 104098], 0, 0], // Spectre Ext.
  [104008, [104046, 104058, 104092, 104097], 0, 0], // UMP45 Ext.
  [104011, [104017, 104029, 104085, 104089, 104125, 104128, 104129, 104138, 104146, 104163, 104177, 104187, 104190, 104210, 104218, 104230, 104239, 104297], 0, 0], // P90 Ext.
  [104013, [104005, 104019, 104039, 104051, 104054, 104060, 104065, 104087, 104088, 104090, 104093, 104094, 104103, 104110, 104111, 104115, 104126, 104127, 104130, 104131, 104139, 104142, 104144, 104145, 104151, 104155, 104157, 104168, 104172, 104173, 104175, 104176, 104178, 104185, 104191, 104196, 104205, 104207, 104209, 104212, 104216, 104221, 104223, 104235, 104237, 104242, 104245, 104249, 104250, 104253], 0, 0], // Kriss S.V
  [104033, [104076, 104096], 0, 0], // AKS74U Ext.
  [104056, [104022, 104037, 104038, 104059, 104105], 104022, 0], // MP7 · Silver MP7 Sl.
  [104106, [104162, 104167], 0, 104162], // PP-19 Bizon · Gold PP-19 Bizon G.
  [104107, [104161, 104164, 104231], 0, 104161], // MP9 Ext · Gold MP9 Ext G.
  [104134, [104135, 104136, 104137, 104159, 104160, 104165, 104180, 104181, 104198, 104199, 104203, 104204, 104214, 104215, 104226, 104247, 104248], 0, 104136], // OA-93 · Gold OA-93 G.
  [104149, [104101, 104132, 104153, 104170, 104188, 104189], 0, 0], // Kriss S.V Midnight
  [104182, [104141], 0, 0], // P90 Ext. Super Star
  [104184, [104102, 104109, 104133, 104150, 104154, 104171], 0, 0], // KrissSuperV_PBNC6_Dummy
  [104211, [104012, 104018, 104030, 104040, 104044, 104061, 104073, 104091, 104104, 104140, 104143, 104152, 104156, 104158, 104169, 104179, 104186, 104192, 104197, 104206, 104208, 104213, 104217, 104222, 104224, 104236, 104238, 104243, 104246, 104254], 0, 0], // Kriss S.V Mech
  [104220, [104082, 104095, 104112, 104219, 104241, 104244, 104255], 0, 104219], // P90 M.C VeraCruz · Gold P90 M.C. G.
  [104234, [104027, 104032, 104064, 104086, 104113, 104148, 104174], 0, 0], // P90 M.C Camo Soldier
  [105001, [105006, 105010, 105011, 105012, 105014, 105028, 105039, 105040, 105049, 105085, 105107], 105010, 105006], // Dragunov · Silver Dragunov Sl. · Gold Dragunov G.
  [105002, [105009, 105024, 105042, 105059], 105009, 105024], // PSG1 · Silver PSG1 Sl. · Gold PSG1 G
  [105004, [105008, 105027, 105043], 105008, 0], // SSG-69 S. · Silver SSG-69 Sl.
  [105005, [105015, 105017, 105026, 105036, 105041, 105050, 105053, 105056, 105064, 105081, 105088, 105092, 105101, 105106, 105109, 105117, 105125, 105127], 0, 105015], // L115A1 · Gold L115A1 G.
  [105029, [105048, 105093], 0, 105093], // VSK94 · Gold VSK94 G.
  [105030, [105057, 105063, 105071, 105079, 105080, 105083, 105084, 105086, 105087, 105091, 105096, 105097, 105099, 105100, 105102, 105103, 105104, 105105, 105108, 105110, 105111, 105112, 105113, 105114, 105115, 105120, 105121, 105122, 105124, 105126, 105130, 105131, 105134, 105135, 105137, 105138, 105140, 105141, 105142, 105143, 105147, 105148, 105173], 0, 105121], // Cheytac M200 · Gold Cheytac M200 G.
  [105034, [105095, 105098], 0, 105095], // DSR-1 · Gold DSR-1 G.
  [105054, [105094], 0, 105094], // SVU S · Gold SVU G.
  [105068, [105119], 0, 0], // XM-2010 Normal
  [105145, [105146], 0, 105146], // PGM Hecate2 · Gold PGM Hecate2 Gold
  [106001, [106007, 106008, 106014, 106015], 106008, 0], // 870MCS · Silver 870MCS Sl.
  [106003, [106006, 106009, 106012, 106016, 106018, 106022, 106024, 106029, 106040, 106054, 106057], 106006, 0], // SPAS-15 · Silver SPAS-15 Sl.
  [106005, [106010, 106017, 106021, 106027, 106030, 106037, 106038, 106049, 106052, 106053, 106055, 106056, 106058, 106059, 106060, 106061, 106062, 106063, 106064, 106065], 106021, 106059], // M1887 · Silver M1887 SL · Gold M1887 G.
  [106020, [106036], 0, 0], // Kel-Tec KSG
  [106033, [106034], 0, 0], // M1887 1st Anniversary
  [106039, [106046, 106048], 0, 106048], // UTS-15 · Gold UTS-15 G.
  [106043, [106044], 0, 106044], // Remington ETA · Gold Remington ETA G.
  [110011, [110012, 110013], 0, 110012], // Ultimax 100 · Gold Ultimax 100 G.
  [118005, [118013], 0, 118013], // Dual Mini Uzi · Gold Dual Mini Uzi G
  [118078, [118079], 0, 0], // KrissSuperV_Dual_Cupid
  [202001, [202005, 202008, 202030, 202032, 202036, 202048, 202051, 202057], 0, 202008], // Desert Eagle · Gold Dessert Eagle Gold
  [202002, [202019, 202035, 202077, 202091], 0, 0], // MK.23 Ext.
  [202007, [202010, 202012, 202017, 202018, 202020, 202049, 202052, 202058, 202059, 202060, 202067, 202072, 202076, 202079, 202080, 202082], 0, 202010], // C. Python · Gold C. Python G.+
  [202014, [202015, 202016, 202068, 202070, 202081], 0, 0], // R.B 454 SS5M
  [202024, [202074], 0, 0], // Kriss Vector SDP
  [202029, [202054], 0, 0], // GL-06
  [202037, [202039], 0, 0], // Glock 18 Turkey
  [213001, [213002, 213003, 213004, 213006, 213007], 213002, 0], // P99&HAK · Silver P99&HAK Sl.
  [214001, [214005, 214008], 0, 0], // Dual Handgun
  [214004, [214010, 214011, 214016], 0, 214010], // Dual D-Eagle G · Gold Dual D-Eagle G (Period)
  [214017, [214018], 0, 214018], // Scorpion Vz.61 · Gold Scorpion Vz.61 G.
  [301001, [301009], 0, 301009], // M-7 · Gold M-7 G.
  [301002, [301042, 301125], 0, 0], // M-9
  [301004, [301011, 301026, 301046], 0, 0], // Amok Kukri
  [301007, [301006, 301012, 301013, 301027, 301028], 0, 0], // Mini Axe
  [301014, [301043, 301044, 301059, 301070, 301084, 301093, 301095, 301096, 301119], 0, 301043], // Combat Machete · Gold Combat Machete G
  [301017, [301050, 301051, 301052, 301057, 301067, 301077, 301079, 301094, 301101, 301108, 301113, 301123, 301124, 301127, 301149], 0, 0], // Fang Blade
  [301018, [301037, 301114], 0, 0], // Ballistic Knife
  [301021, [301023, 301065, 301104], 0, 0], // Keris
  [301025, [301080], 0, 0], // Field Shovel
  [301041, [301082], 0, 0], // Arabian Sword
  [301058, [301060, 301073, 301074], 0, 0], // Chinese Kitchen Knife
  [301063, [301081], 0, 0], // Field_Shovel_Dummy
  [301086, [301088, 301090], 0, 0], // Madness_Kukrii
  [301098, [301099], 0, 0], // Hair Dryer
  [315001, [315002, 315004, 315006, 315011], 0, 0], // Dual Knife
  [315003, [315005, 315007, 315009, 315010], 0, 0], // Dual Boneknife
];

const BASE = new Map<number, number>();
const SKIN_TIER = new Map<number, "silver" | "gold">();
const SKINS = new Map<number, { silver?: number; gold?: number }>();
for (const [base, variants, silver, gold] of FAMILIES) {
  for (const v of variants) BASE.set(v, base);
  const s: { silver?: number; gold?: number } = {};
  if (silver) { s.silver = silver; SKIN_TIER.set(silver, "silver"); }
  if (gold) { s.gold = gold; SKIN_TIER.set(gold, "gold"); }
  if (silver || gold) SKINS.set(base, s);
}

/** The base gun whose stats an item fires with: itself unless it is a variant. */
export const weaponBase = (id: number): number => BASE.get(id) ?? id;
/** A removed copy of a base gun: never sold or gifted, and it fires with the base's stats. */
export const isWeaponVariant = (id: number): boolean => BASE.has(id);
/** "silver" / "gold" when the item is the cosmetic skin of that tier for its base. */
export const skinTier = (id: number): "silver" | "gold" | undefined => SKIN_TIER.get(id);
/** The cosmetic skins of a base gun. */
export const skinsOf = (base: number): { silver?: number; gold?: number } => SKINS.get(base) ?? {};
