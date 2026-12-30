// 三张用户截图的可见数值。坐标是本夹具自定的行优先、零起点，不代表真实协议编号。
// 未击杀目标的初始血量在截图中不可见，使用测试值，不据此声称已还原线上分数。
export function riverScreens() {
  const ally = (index, kind, power) => ({ index, name: kind + '伙伴', level: Math.log2(power) + 1 });
  const enemy = (index, hp, maxHp = 18) => ({ index, name: '邪祟', hp, maxHp });
  const boss = (index, hp) => ({ index, name: '大型邪祟', hp, maxHp: 35 });
  const scroll = index => ({ index, name: '追远密卷' });
  const fixed = [ally(2,'男',2), ally(3,'女',2), ally(5,'男',4), ally(8,'男',2)];
  const left = ally(0,'女',2), center = ally(7,'女',2), right = ally(9,'男',4);
  const rest = [ally(0,'男',1), ally(1,'女',1)];
  return [
    { round: 1, score: 3953, frozen: false, rest: [],
      partner: [...fixed, left, center, ally(1,'男',2), ally(9,'男',2)],
      battlefield: [enemy(0,18), { index: 2, name: '血瓷瓶' }, boss(4,29), enemy(5,18), scroll(12), enemy(13,11), enemy(15,12), enemy(27,2)] },
    { round: 2, score: 4011, frozen: false, rest,
      partner: [...fixed, left, center, right],
      battlefield: [enemy(0,20,20), scroll(1), enemy(5,16), boss(9,23), enemy(10,16), enemy(18,7), enemy(20,6)] },
    { round: 3, score: 4069, frozen: false, rest,
      partner: [...fixed, ally(0,'女',4), right],
      battlefield: [enemy(2,20,20), enemy(5,16,20), scroll(6), enemy(10,12), boss(14,17), enemy(15,10), enemy(23,3)] },
  ];
}

// 网页回放第 2→3 回合的必要字段。真实信物不是 1 血怪物，不应计入击杀分。
export function riverTokenRounds() {
  const ally = index => ({ index, name: '男伙伴', level: 1 });
  const mob = index => ({ index, name: '小怪', hp: 1, maxHp: 1 });
  const token = { index: 2, name: '男信物', hp: 0, maxHp: 0 };
  return [
    { round: 2, score: 41, partner: [ally(1)], rest: [], battlefield: [mob(4)] },
    { round: 3, score: 82, partner: [ally(4)], rest: [], battlefield: [mob(1), token] },
  ];
}

// 按连续五步回放还原，饮料由测试单独模拟；不保存登录信息和无关库存。
export function riverOpening() {
  const mob = (index, hp = 1) => ({ index, name: '小怪', hp, maxHp: hp });
  const token = index => ({ index, name: '男信物', hp: 0, maxHp: 0 });
  const ally = index => ({ index, name: '男伙伴', level: 1 });
  const op = (fromZone, fromIndex, toIndex) => ({ fromZone, fromIndex, toIndex });
  return [
    [0, [], true, [mob(1)], op(1,0,1)],
    [41, [1], false, [mob(4)], op(2,1,4)],
    [82, [4], false, [mob(1), token(2)], op(2,4,2)],
    [122, [2], true, [mob(0), mob(6)], op(1,0,1)],
    [163, [1,2], false, [mob(1), token(4), mob(5)], op(2,2,4)],
    [204, [1,4], true, [mob(4,2), mob(10)]],
  ].map(([score, indices, reserve, battlefield, operation], i) => ({ round: i+1, score, partner: indices.map(ally),
    rest: reserve ? [ally(0)] : [], battlefield, itemUse: [], frozen: false, operation }));
}

// 第 12～17 回合实战中的敌人、伙伴与动作；保留原始格号及初始血量，省略角色和期次。
export function riverMidgame() {
  const mob = (index, hp, maxHp = hp) => ({ index, name: '小怪', hp, maxHp });
  const man = (index, level = 1) => ({ index, name: '男伙伴', level });
  const woman = index => ({ index, name: '女伙伴', level: 1 });
  const op = (fromIndex, toIndex, fromZone = 2) => ({ fromZone, fromIndex, toIndex });
  const boss = { index: 13, name: '大怪', hp: 2, maxHp: 5 };
  const token = { index: 0, name: '男信物', hp: 0, maxHp: 0 };
  return [
    [454, [woman(2),man(0),man(3,2)], [mob(2,3),mob(5,2),boss], op(0,2)],
    [499, [woman(0),man(2),man(3,2)], [mob(4,4),mob(7,2,3),mob(10,1,2)], op(3,4)],
    [541, [woman(0),man(2),man(4,2)], [mob(0,2),mob(9,2,4),mob(12,1,3)], op(0,2)],
    [588, [woman(2),man(0),man(4,2)], [token,mob(3,3),mob(5,1,2)], op(0,4)],
    [630, [woman(2),man(0,2),man(4)], [mob(1,2),mob(8,3)], op(0,3,1)],
    [670, [woman(2),man(0,2),man(3),man(4)], [mob(3,3),mob(6,2),mob(13,2,3)]],
  ].map(([score, partner, battlefield, operation], i) => ({ round: 12+i, score, partner, battlefield, operation,
    rest: i === 4 ? [man(0)] : [], itemUse: [], frozen: false }));
}

export const riverTestConfig = { tables: {
  SnowBallItemCfg: { data: [
    { itemId: '打雪仗冰冻符', maxUsePerGame: 5, maxUsePerRound: 1 },
    { itemId: '打雪仗火焰符', maxUsePerGame: 5, maxUsePerRound: -1 },
  ] },
  SnowBallParamCfg: { data: [{ actionCostStamina: 1, actionScore: 40, secondRestUnlockScore: 1000 }] },
  SnowBallPartnerCfg: { data: ['男伙伴','女伙伴'].flatMap(partnerId =>
    Array.from({ length: 10 }, (_, i) => ({ partnerId, level: i + 1, power: 2 ** i,
      bulletCount: partnerId === '女伙伴' || i === 0 ? 1 : i < 3 ? 2 : 4 }))) },
} };

// 第 60 回合的实测局面：两张备选、五张上阵，左路底线还有 13 血。
export function riverRound60() {
  return { round: 60, score: 2828, frozen: false, itemUse: [],
    partner: [[0, '女', 2], [1, '男', 1], [4, '男', 1], [5, '男', 4], [8, '女', 2]]
      .map(([index, kind, level]) => ({ index, name: kind + '伙伴', level })),
    rest: ['男伙伴', '女伙伴'].map((name, index) => ({ index, name, level: 1 })),
    battlefield: [[25, 13, 15], [16, 12, 15], [11, 16, 16], [8, 14, 16], [0, 0, 0], [2, 23, 23], [4, 15, 15]]
      .map(([index, hp, maxHp]) => ({ index, hp, maxHp, name: index === 0 ? '男信物' : index === 2 ? '大怪' : '小怪' })) };
}
