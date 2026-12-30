// 客户端只接收棋盘和战斗数值，不转发整份活动回包或其他账号数据。
export function riverPlannerInput(snapshot, config, stamina, multiplier, inventory) {
  if (!snapshot || ![snapshot.battlefield, snapshot.partner, snapshot.rest].every(Array.isArray)) return null;
  const tiers = config?.tables?.SnowBallPartnerCfg?.data;
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const params = config.tables.SnowBallParamCfg?.data?.[0];
  // 使用次数是单局限制，背包数量是实际张数。十倍消耗时不能把一张符当成一次。
  const items = {};
  for (const [kind, id] of [['ice', '打雪仗冰冻符'], ['fire', '打雪仗火焰符']]) {
    const limits = config.tables.SnowBallItemCfg?.data?.filter(row => row.itemId === id);
    if (limits?.length !== 1 || !Array.isArray(snapshot.itemUse)) continue;
    const { maxUsePerGame: limit, maxUsePerRound: perRound } = limits[0];
    const uses = snapshot.itemUse.filter(row => row.itemId === id);
    const used = uses.length ? uses[0].usedCount : 0;
    if (uses.length > 1 || !Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 1
      || !Number.isSafeInteger(perRound) || (perRound !== -1 && perRound < 1)) continue;
    const count = inventory ? inventory.get(id) ?? 0 : null;
    items[kind] = { used, limit, count: Number.isSafeInteger(count) && count >= 0 ? count : null };
  }
  const partners = list => list.map(({ index, name, level }) => ({ index, name, level }));
  return {
    round: snapshot.round, score: snapshot.score, items, frozen: snapshot.frozen === true, stamina, multiplier,
    cost: params?.actionCostStamina, base: params?.actionScore,
    battlefield: snapshot.battlefield.map(({ index, name, hp, maxHp }) => ({ index, name, hp, maxHp })),
    partner: partners(snapshot.partner), rest: partners(snapshot.rest),
    tiers: tiers.map(({ partnerId, level, power, bulletCount }) => ({ partnerId, level, power, bulletCount })),
  };
}

// 由 page.mjs 直接嵌入，和离线回放共用同一份纯函数。坐标只用于预览，不生成游戏请求。
export function createRiverPlanner() {
  const cols = 5, rows = 6;
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const role = name => ({ 男伙伴: '男', 李追远: '男', 女伙伴: '女', 秦璃: '女' })[name];
  const slot = (index, height, layout) => {
    const i = index - (layout & 1);
    if (!Number.isInteger(index) || i < 0 || i >= cols * height) throw Error('格子索引越界，请切换编号方式。');
    const y = layout & 4 ? i % height : Math.floor(i / cols);
    const x = layout & 4 ? Math.floor(i / height) : i % cols;
    return (layout & 2 ? height - 1 - y : y) * cols + x;
  };
  function decode(input, { field = 0, team = 0, capacity = 2, spans = {} } = {}) {
    if (![1, 2, 3].includes(capacity) || input.rest.length > capacity) throw Error('请核对已解锁的休息位数量。');
    if (![field, team].every(n => Number.isInteger(n) && n >= 0 && n < 8)) throw Error('棋盘编号方式无效。');
    const types = new Map();
    for (const { partnerId, level, power, bulletCount } of input.tiers) {
      const kind = role(partnerId);
      if (!kind || !positive(level) || !positive(power) || !positive(bulletCount) || bulletCount > 4) continue;
      types.set(kind + level, { kind, level, power, bullets: bulletCount });
    }
    const unit = p => {
      const found = types.get(role(p.name) + p.level);
      if (!found) throw Error('伙伴类型或等级无法确认，本轮不推演。');
      return found;
    };
    const allies = Array(10).fill(null);
    for (const p of input.partner) {
      const i = slot(p.index, 2, team);
      if (allies[i]) throw Error('上阵格重复，请刷新活动。');
      allies[i] = unit(p);
    }
    const occupied = new Set();
    const cells = input.battlefield.map(cell => {
      const i = slot(cell.index, rows, field), x = i % cols, y = Math.floor(i / cols);
      if (occupied.has(i)) throw Error('战场格重复，请刷新活动。');
      occupied.add(i);
      // 走江回包用信物名而非画面名称，信物的 hp 和 maxHp 均可为 0。未知零血目标仍停止推演。
      const gift = cell.name === '男信物' || /密卷/.test(cell.name) ? '男'
        : cell.name === '女信物' || /瓷瓶/.test(cell.name) ? '女' : null;
      if (gift && !types.has(gift + 1)) throw Error('缺少新伙伴的属性配置。');
      if (!gift && (!cell.name || !positive(cell.hp) || !positive(cell.maxHp) || cell.maxHp < cell.hp)) {
        throw Error('战场目标或初始血量无法确认，本轮不推演。');
      }
      const side = gift ? 0 : spans[cell.index] ?? 0;
      if (![0, -1, 1].includes(side) || x + side < 0 || x + side >= cols) throw Error('大型目标的覆盖范围超出棋盘。');
      return { ...cell, x, y, side, gift };
    }).sort((a, b) => b.y - a.y || a.x - b.x);
    return { cells, allies, rest: input.rest.map(unit), capacity, types, frozen: input.frozen,
      items: input.items, multiplier: input.multiplier, stamina: input.stamina, cost: input.cost,
      round: input.round, score: input.score, base: input.base };

  }

  // 同列前后排在当前模型中等价；同类同级只能向目标合成，不能当作交换。
  function* moves(board) {
    const { allies, rest, types } = board;
    for (const [to, target] of allies.entries()) {
      if (!target) {
        for (const [from, unit] of rest.entries()) yield { kind: '放置', from, to, unit };
      }
      for (const [from, unit] of allies.entries()) {
        if (!unit || from === to) continue;
        if (!target) yield { kind: '移动', from, to, unit };
        else if (target === unit) {
          const upgrade = types.get(unit.kind + (unit.level + 1));
          if (upgrade && unit.level < 10) yield { kind: '合成', from, to, unit, upgrade };
        } else if (from < to) yield { kind: '交换', from, to, unit };
      }
    }
  }

  // 试算假设：秦璃先结算整列，李追远把总攻击力均分给符纸，逐张选择最前目标。
  // 另一分支先结算符纸，用较差的结果选第一步。不凭空补入尚未出现的敌人。
  function step(board, move, arrowsFirst = false) {
    const allies = board.allies.slice(), rest = board.rest.slice();
    if (move.kind === '放置') rest.splice(move.from, 1);
    else allies[move.from] = move.kind === '交换' ? allies[move.to] : null;
    allies[move.to] = move.upgrade ?? move.unit;
    const cells = board.cells.map(c => ({ ...c }));
    let kills = 0, score = 0, recruits = 0, missed = 0;
    const hit = (cell, damage) => {
      if (cell.gift) {
        if (rest.length < board.capacity) { rest.push(board.types.get(cell.gift + 1)); recruits++; }
        else missed++;
        cell.gone = true;
      } else if ((cell.hp -= damage) <= 0) {
        cell.gone = true;
        kills++;
        score += cell.maxHp;
      }
    };
    for (const kind of arrowsFirst ? ['男', '女'] : ['女', '男']) {
      for (let i = 0; i < allies.length; i++) {
        const unit = allies[i];
        if (unit?.kind !== kind) continue;
        const x = i % cols;
        let shots = unit.bullets;
        for (const cell of cells) {
          if (cell.gone || (cell.x !== x && cell.x + cell.side !== x)) continue;
          if (kind === '女') {
            if (!cell.gift) hit(cell, unit.power);
          } else {
            while (shots && !cell.gone) { hit(cell, unit.power / unit.bullets); shots--; }
            if (!shots) break;
          }
        }
      }
    }
    const remaining = cells.filter(cell => !cell.gone);
    if (!board.frozen) for (const cell of remaining) cell.y++;
    const breaches = remaining.filter(c => !c.gift && c.y >= rows);
    const next = { ...board, allies, rest, frozen: false, cells: remaining.filter(c => c.y < rows) };
    return { next, breaches, kills, score, recruits, missed };
  }

  function evaluate(result) {
    const { next, score, recruits, missed } = result;
    const protectedCols = new Set();
    for (const [i, unit] of next.allies.entries()) if (unit) protectedCols.add(i % cols);
    // 这是比较不同局面的策略权重，绝不计入面板的实际功德。
    let value = score + 16 * recruits - 12 * missed + 3 * protectedCols.size;
    for (const c of next.cells) {
      if (c.gift) continue;
      const turns = rows - c.y;
      value -= Math.min(c.hp, 60) / (turns * turns);
      if (!protectedCols.has(c.x) && !protectedCols.has(c.x + c.side)) value -= 8 / turns;
    }
    return value;
  }
  const position = i => `第${i % cols + 1}列${i < cols ? '前' : '后'}排`;
  function describe(move) {
    const who = (move.unit.kind === '男' ? '李追远' : '秦璃') + '（' + move.unit.power + '）';
    const from = move.kind === '放置' ? '休息区' : position(move.from);
    const to = position(move.to);
    if (move.kind === '交换') return `将${from}的${who}与${to}的伙伴交换位置`;
    if (move.upgrade) return `将${from}的${who}拖到${to}，合成为${move.upgrade.power}`;
    return `将${from}的${who}${move.kind}到${to}`;
  }
  // 自动对局会把大怪的可能占列和两种攻击顺序一起比较。每轮只兑现第一步，
  // 新刷目标不进入估值；下一步拿到真实快照后重新搜索，不执行旧预测的后续动作。
  function normalMoves(board, variants, finalStep) {
    let best = null, fallback = null, checked = 0;
    const replies = new Map();
    function continuation(next) {
      // 前排、后排与休息区都参与去重；顺序相同的输出不重复展开整棵子树。
      const key = [lineup(next), bench(next), next.cells.map(c => [c.index, c.side, c.hp].join(':')).join(',')].join('|');
      if (replies.has(key)) return replies.get(key);
      let follow = -Infinity;
      for (const reply of moves(next)) {
        const a = step(next, reply), b = step(next, reply, true);
        if (!a.breaches.length && !b.breaches.length) follow = Math.max(follow, Math.min(evaluate(a), evaluate(b)));
      }
      replies.set(key, follow);
      return follow;
    }
    for (const move of moves(board)) {
      checked++;
      const outcomes = variants.flatMap(v => [step(v, move), step(v, move, true)]);
      const score = Math.min(...outcomes.map(o => o.score));
      const safe = outcomes.filter(o => !o.breaches.length).length;
      if (safe !== outcomes.length) {
        // 不提前停局时，先争取存活机会，再最大化本步保底击杀分。
        if (!fallback || safe > fallback.safe || (safe === fallback.safe && score > fallback.score)) {
          fallback = { move, safe, score, action: describe(move), safeNext: false };
        }
        continue;
      }
      let utility = Infinity, safeNext = true;
      for (const first of outcomes) {
        const follow = finalStep ? 0 : continuation(first.next);
        if (!Number.isFinite(follow)) safeNext = false;
        utility = Math.min(utility, finalStep ? first.score : evaluate(first) + (Number.isFinite(follow) ? 0.75 * follow : 0));
      }
      if (!best || (safeNext !== best.safeNext ? safeNext : utility > best.utility)) {
        best = { move, utility, safeNext, action: describe(move), score,
          kills: Math.min(...outcomes.map(o => o.kills)), recruits: Math.min(...outcomes.map(o => o.recruits)) };
      }
    }
    return { checked, best, fallback };
  }
  // 只有普通操作全部失守时才试算单张道具。道具不是普通行动，不能把效果和下一步绑定提交。
  function rescue(board, variants, finalStep) {
    const { items, multiplier, cost, stamina } = board;
    if (!positive(stamina) || !positive(cost) || !positive(multiplier) || stamina < multiplier * cost) return null;
    const available = item => item && Number.isSafeInteger(item.count) && item.count >= multiplier
      && Number.isSafeInteger(item.used) && item.used >= 0 && item.used < item.limit;
    const candidates = [];
    if (available(items?.ice) && !board.frozen) {
      candidates.push({ kind: 'ice', action: '使用冰冻符', column: 0, apply: v => ({ ...v, frozen: true }) });
    }
    if (available(items?.fire)) {
      // 只尝试覆盖底线威胁的列。跨列目标只移除一次，不假定火焰符会奖励击杀分。
      const danger = new Set(board.cells.filter(c => !c.gift && c.y === rows - 1).flatMap(c => [c.x, c.x + c.side]));
      for (const x of danger) {
        candidates.push({ kind: 'fire', column: x, action: `对第${x+1}列使用火焰符`,
          apply: v => ({ ...v, cells: v.cells.filter(c => c.gift || (c.x !== x && c.x + c.side !== x)) }) });
      }
    }
    let best = null;
    for (const candidate of candidates) {
      const after = normalMoves(candidate.apply(board), variants.map(candidate.apply), finalStep).best;
      if (!after) continue;
      if (!best || (after.safeNext !== best.safeNext ? after.safeNext : after.utility > best.utility)) {
        best = { kind: candidate.kind, column: candidate.column, action: candidate.action, cost: multiplier, safeNext: after.safeNext, utility: after.utility };
      }
    }
    return best;
  }

  const unitKey = unit => unit ? unit.kind + unit.level : '-';
  const lineup = board => board.allies.map(unitKey).join(',');
  const bench = board => board.rest.map(unitKey).sort().join(',');
  const cellKey = c => JSON.stringify([c.x, c.y, c.name, c.hp ?? 0, c.maxHp ?? 0]);
  const targets = cells => cells.map(cellKey).sort().join(';');
  // 只对照相邻的两份真实快照。预演之后用户可以自行改走其他步，不假定用户照做。
  function compare(previous, actual, executedMove = null) {
    const stop = reason => ({ matched: false, reason });
    if (!Number.isSafeInteger(previous.round) || actual.round !== previous.round + 1) return stop('两份战场不是相邻回合');
    if (!positive(previous.multiplier) || previous.multiplier !== actual.multiplier || !positive(previous.base)
      || previous.base !== actual.base || ![previous.score, actual.score].every(n => Number.isSafeInteger(n) && n >= 0)) {
      return stop('积分、倍率或基础分无法核对');
    }
    if (actual.frozen || ['fire', 'ice'].some(k => previous.items?.[k]?.used !== actual.items?.[k]?.used)) {
      return stop('道具状态发生了变化');
    }
    const gain = actual.score - previous.score;
    const front = lineup(actual), rest = bench(actual);
    // 正常前进时只忽略新出现的顶行；冻结时原先的顶行也必须完整保留。
    const existing = targets(actual.cells.filter(c => previous.frozen || c.y > 0));
    const matches = [];
    let differences = ['上阵伙伴位置或等级不符'];
    let closest = Infinity;
    // 自动校准必须复核实际提交的那一步，不能用另一种碰巧相符的走法代替。
    for (const move of executedMove ? [executedMove] : moves(previous)) {
      for (const arrowsFirst of [false, true]) {
        const result = step(previous, move, arrowsFirst), predicted = result.next;
        if (result.breaches.length || lineup(predicted) !== front) continue;
        const diff = [];
        if (bench(predicted) !== rest) diff.push('休息区伙伴不符');
        if (existing !== targets(predicted.cells)) diff.push('敌人血量、位置或道具不符');
        if ((previous.base + result.score) * previous.multiplier !== gain) diff.push('本局积分增量不符');
        if (diff.length) {
          if (diff.length < closest) { closest = diff.length; differences = diff; }
          else if (diff.length === closest) differences = [...new Set([...differences, ...diff])];
          continue;
        }
        // 按移动后的目标位置找回占列，绝不将旧索引直接套在新刷出的敌人上。
        const spans = {};
        for (const c of predicted.cells) if (c.side) {
          const found = actual.cells.find(t => t.x === c.x && t.y === c.y);
          spans[found.index] = c.side;
        }
        matches.push({ action: describe(move), arrowsFirst, spans });
      }
    }
    if (!matches.length) return stop(differences.join('或'));
    if (matches.some(m => JSON.stringify(m.spans) !== JSON.stringify(matches[0].spans))) return stop('大型目标占列不唯一');
    return { matched: true, gain, spans: matches[0].spans,
      action: matches.every(m => m.action === matches[0].action) ? matches[0].action : null,
      order: matches.every(m => m.arrowsFirst === matches[0].arrowsFirst) ? (matches[0].arrowsFirst ? '符纸优先' : '闪电优先') : null };
  }
  function choose(board, { variants = [board], finalStep = false } = {}) {
    const result = normalMoves(board, variants, finalStep);
    if (!result.best && result.checked) result.rescue = rescue(board, variants, finalStep);
    return result;
  }
  // 将模型格还原为本局的真实编号。休息区数组顺序不一定等于协议索引。
  function operation(input, options, move) {
    const team = options.team ?? 0;
    const indices = Array.from({ length: 10 }, (_, i) => i + (team & 1));
    const wire = pos => indices.find(index => slot(index, 2, team) === pos);
    const rest = move.kind === '放置';
    const fromIndex = rest ? input.rest[move.from]?.index : wire(move.from);
    const source = rest ? input.rest : input.partner;
    const toIndex = wire(move.to);
    if (!Number.isSafeInteger(fromIndex) || fromIndex < 0 || source.filter(p => p.index === fromIndex).length !== 1
      || toIndex === undefined) throw Error('伙伴编号不明确，请先导出当前战场。');
    return { fromZone: rest ? 1 : 2, fromIndex, toIndex };
  }
  // 网页与服务端共用实战校准范围。已有二级伙伴不等于已经验证了合成操作。
  function batchBlock(input, options, best) {
    if (input.multiplier !== 1 || input.cost !== 1 || input.base !== 40) return '仅支持 1 倍、每步 1 瓶和 40 基础分';
    if (options.field !== 0 || options.team !== 0 || options.capacity !== 1 || Object.values(options.spans ?? {}).some(Boolean)) {
      return '仅支持默认编号、单休息位和单列目标';
    }
    if (input.frozen || ['ice', 'fire'].some(k => input.items?.[k]?.used !== 0)) return '本局道具状态尚未验证';
    if (input.rest.length > 1 || input.rest.some(p => p.index !== 0 || p.name !== '男伙伴' || p.level !== 1)) {
      return '休息区仅验证过首位的一级李追远';
    }
    for (const p of [...input.partner, ...input.rest]) {
      const supported = p.name === '男伙伴' ? [1, 2].includes(p.level) : p.name === '女伙伴' && p.level === 1;
      if (!supported) return '上阵伙伴仅验证过一、二级李追远和一级秦璃';
      const tiers = input.tiers.filter(t => t.partnerId === p.name && t.level === p.level);
      if (tiers.length !== 1 || tiers[0].power !== p.level || tiers[0].bulletCount !== p.level) return '伙伴伤害配置已变化';
    }
    for (const cell of input.battlefield) {
      if (cell.name === '男信物' && cell.hp === 0 && cell.maxHp === 0) continue;
      if (cell.name === '大怪') return '大怪的跨列判定尚未确认';
      if (cell.name !== '小怪') return `尚未验证目标「${cell.name}」`;
      if (!positive(cell.maxHp) || cell.maxHp > 4 || !positive(cell.hp) || cell.hp > cell.maxHp) {
        return `尚未验证 ${cell.maxHp} 血小怪的伤害与计分`;
      }
    }
    if (!best || !best.safeNext) return '未找到连续两回合都能守住防线的走法';
    if (!['放置', '移动', '交换'].includes(best.move.kind)) return `尚未验证${best.move.kind}操作`;
    // 第 12～17 回合只验证了秦璃攻击单个敌人。检查换位后的实际攻击列，而非她的原列。
    const { allies } = step(decode(input, options), best.move).next;
    for (let x = 0; x < cols; x++) {
      if (allies[x] && allies[x + cols]) return '同列前后排伙伴的攻击顺序尚未确认';
      if ((allies[x] ?? allies[x + cols])?.kind !== '女') continue;
      const targets = input.battlefield.filter(cell => cell.index % cols === x);
      if (targets.length > 1 || targets.some(cell => cell.name !== '小怪')) return '秦璃同列多目标或信物结算尚未确认';
    }
    return '';
  }
  return { decode, moves, step, choose, compare, operation, batchBlock };
}
