const TOOL_NAMES = { white_stick: '白木椿', gasoline: '汽油', rusty_chain: '锈锁链' };
const TOKEN_NAMES = { key: '钥匙', password: '密码', notebook: '手记', doll: '玛丽小姐的人偶',
  weakness_clue: '讨伐情报', weapon: '讨伐道具', amulet: '古怪护符', extinguisher: '灭火器',
  safe: '转轮式保险箱', hidden_exit: '隐藏出口', remains: '亡骸', empty_box: '空箱' };
const ITEM_NAMES = { walkie_talkie: '对讲机', spirit_pen: '笔仙', ventriloquist_doll: '腹语人偶', stethoscope: '听诊器',
  nightmare_letter: '噩梦的来信', shrine_bell: '深菱神社之铃', relic_ring: '遗物戒指', smartphone: '智能手机',
  suitcase: '行李箱', dowsing_rod: '占卜棒', deduction: '归纳推理法', night_vision: '夜视仪',
  amulet: '古怪护符', extinguisher: '灭火器', weapon: '讨伐道具' };
const POWER_NAMES = ['', '就在你身旁', '马上就到哟', '打不开的门', '动来动去', '我在你身后',
  '好想打开它', '快把它给我', '我的玛丽小姐', '虚假的回应', '鬼来电', '虚假的哭喊'];
const ROOM_NAMES = { hall_room: '一楼大厅', study_room: '书房／深色房间', bathroom_room: '浴室',
  dining_room: '餐厅', upstairs_hall: '二楼大厅／深蓝寝室', basement_room: '地下室',
  children_room: '儿童房', storage_room: '储藏室／厨房', living_room: '客厅' };
const TOKEN_EFFECTS = {
  key: '携带钥匙窥探隐藏出口，即可逃脱。',
  password: '密码标志表示保险箱未使用的数字，用于排除；保险箱的密码由另外三个数字组成，顺序无关。',
  doll: '携带玛丽小姐的人偶窥探亡骸，即可超度。',
  weapon: '消耗标准行动指定角落进行讨伐；使用后该道具移出游戏。先核对已知讨伐情报。',
  amulet: '消耗标准行动和护符，移除箱娃可用能力栏中的一张能力。',
  extinguisher: '仅限持有者在自己的回合翻牌使无声累计超过10时，消耗灭火器跳过本次箱娃行动。进入箱娃阶段后，使用时机结束。',
  safe: '不能获取；窥探后猜测三个密码数字，全部正确即可取得钥匙。',
  hidden_exit: '不能获取；携带钥匙窥探这里即可逃脱。',
  remains: '不能获取；携带玛丽小姐的人偶窥探这里即可超度。',
  empty_box: '这是空箱，不能获取。',
};
const PUBLIC = '全员可见';
const PRIVATE = '仅你可见';
const changed = (before, after) => JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
const added = (before = [], after = []) => after.filter(value => !before.some(old => old.id === value.id));
const playerName = (state, id) => state.players?.find(player => player.id === id)?.name || '玩家';
const powerName = card => {
  const id = Number(typeof card === 'object' ? card?.id ?? card?.powerId : card);
  return `${Number.isInteger(id) && id > 0 ? `NO.${id} ` : ''}${card?.name || POWER_NAMES[id] || '箱娃之力'}`;
};
function tokenName(token) {
  if (token.name) return token.name;
  if (token.type === 'weapon') return TOOL_NAMES[token.tool] || TOKEN_NAMES.weapon;
  if (token.type === 'weakness_clue') return `${TOOL_NAMES[token.tool] || '讨伐道具'}无效`;
  return `${TOKEN_NAMES[token.type] || '标志'}${token.number ?? ''}`;
}
function tokenDescription(token) {
  if (token.type === 'password') return TOKEN_EFFECTS.password;
  if (token.description) return token.description;
  if (token.power) return `对应能力：${powerName(token.power)}：${token.power.description} 这是卡面说明，是否生效以当前状态为准。`;
  if (token.type === 'weakness_clue') return `讨伐情报：${TOOL_NAMES[token.tool] || '该讨伐道具'}对箱娃无效。`;
  return TOKEN_EFFECTS[token.type] || '可在当前操作中查看详情。';
}
const tokenSymbol = token => ['key', 'password', 'weapon', 'notebook', 'doll'].includes(token.type) ? token.type : 'item';
function roomName(state, id) {
  return state.round?.items?.roomOptions?.find(room => room.id === id)?.name || ROOM_NAMES[id] || '宣告的房间';
}
function appendedLogs(before = [], after = []) {
  for (let overlap = Math.min(before.length, after.length); overlap > 0; overlap--) {
    if (before.slice(-overlap).every((entry, index) => entry === after[index])) return after.slice(overlap);
  }
  return after;
}

export function describeItemEvent(event, state, locationName = id => id) {
  const actor = playerName(state, event.userId);
  if (event.kind === 'death') return { title: `${actor}已死亡，转为箱人`, body: `死亡位置：${locationName(event.cornerId)}。这是死亡时的公开位置，之后的潜伏继续保密。` };
  const item = event.name || ITEM_NAMES[event.itemId] || '道具';
  const status = event.status || 'triggered';
  const verb = { declared: '声明使用', triggered: '使用', interrupted: '使用被打断：', ineffective: '使用未生效：' }[status] || '使用';
  let body = status === 'declared' ? '这是使用声明，尚未完成结算。' : status === 'interrupted' ? '原行动已被打断，请按当前操作提示继续。'
    : status === 'ineffective' ? '本次效果未生效，请以当前盘面和结算为准。' : '本次效果已触发。';
  if (event.cornerId) body += ` 公开位置：${locationName(event.cornerId)}。`;
  if (event.kind === 'item_answer') body = `箱娃${event.itemId === 'ventriloquist_doll' ? event.answer ? '大喊：我是玛丽小姐' : '没有叫喊' : `回答：${typeof event.answer === 'boolean' ? event.answer ? '是' : '否' : ({ '-1': '地下室', 1: '一楼', 2: '二楼' }[event.answer] || event.answer)}`}。`;
  if (event.notebooks?.length) body += ` 公开手记${event.notebooks.map(token => token.number).join('、')}。`;
  if (event.itemId === 'walkie_talkie' && event.operation) {
    body += ` ${actor}与${playerName(state, event.targetId)}${event.operation === 'pair' ? '建立固定配对' : '进行标志互看'}；私聊与展示内容不公开。`;
  }
  return { title: `${actor}${verb}${item}`, body };
}

/** Compare only the current participant's already-filtered server snapshots.
 * History is local to this page; refreshing establishes a quiet new baseline. */
export function createFeedbackTracker({ limit = 20, locationName = id => id } = {}) {
  let previous = null;
  let history = [];
  let sequence = 0;
  const clear = () => { previous = null; history = []; sequence = 0; };
  return {
    clear,
    resetBaseline() { previous = null; },
    items: () => structuredClone(history),
    active: () => structuredClone(history.find(entry => !entry.dismissed) || null),
    dismiss(id) {
      const entry = history.find(entry => entry.id === id);
      if (entry) entry.dismissed = true;
    },
    receive(next) {
      if (!next) return [];
      if (previous && (previous.code !== next.code || previous.you !== next.you)) clear();
      if (!previous) { previous = structuredClone(next); return []; }
      if (next.version <= previous.version) return [];
      const before = previous;
      previous = structuredClone(next);
      const events = [];
      const push = (title, body, tone = 'info', privateLabel = PUBLIC, highlight = false, symbol = 'event', view = 'action', requiresResponse = false, cornerId = null, details = {}) => {
        events.push({ id: `${next.code}:${next.you}:${next.version}:${++sequence}`, version: next.version,
          title, body, tone, privateLabel, highlight, symbol, view, requiresResponse, dismissed: false,
          ...(cornerId ? { cornerId } : {}), ...details });
      };
      const finish = () => {
        history = [...events].reverse().concat(history).slice(0, limit);
        return structuredClone(events);
      };
      const logs = appendedLogs(before.log, next.log);
      const undo = logs.some(log => /(?:撤销了上一步|已撤销上一步)/.test(log))
        || next.undo?.steps < before.undo?.steps && /撤销/.test(next.log?.at(-1) || '');
      if (undo) {
        push('已撤销上一步', '盘面和随身物品已恢复到上一步；请按当前提示继续。', 'attention');
        return finish();
      }
      const vote = next.undo?.pending;
      if (vote && vote.id !== before.undo?.pending?.id && vote.requiredIds?.includes(next.you)
          && !vote.approvedIds?.includes(next.you)) {
        push('请回应撤销请求', '请查看当前撤销表决，选择同意或继续当前进度；关闭提示不会替你投票。', 'attention', PRIVATE, true, 'event', 'action', true);
      }

      const ownChoice = next.initialItems?.find(choice => choice.playerId === next.you);
      if (ownChoice && !before.initialItems?.some(choice => choice.playerId === next.you && choice.itemId === ownChoice.itemId)) {
        push(`获得了${ownChoice.itemName || ownChoice.name || '初始道具'}`, ownChoice.itemDescription || '道具已放入你的随身物品，可随时查看效果。', 'success', PRIVATE, false, 'item', 'inventory');
      }
      if (next.initialPower && changed(before.initialPower, next.initialPower)) {
        push(`初始能力：${powerName(next.initialPower)}`, `${next.initialPower.description || '只有你能看到这张初始能力。'} 仍需按时机设置和发动。`, 'success', PRIVATE, false, 'power', 'inventory');
      }
      const round = next.round;
      const oldRound = before.round;
      if (!round || !oldRound) return finish();
      const ownStatus = round.visitors?.find(player => player.id === next.you)?.status;
      const oldStatus = oldRound.visitors?.find(player => player.id === next.you)?.status;
      const died = oldStatus === 'alive' && ownStatus !== 'alive';
      const resolution = round.result ? null : round.resolution;
      const newFinding = resolution?.token && changed(oldRound.resolution, resolution)
        && !(oldRound.resolution?.token?.id === resolution.token.id && oldRound.resolution?.cornerId === resolution.cornerId);
      for (const event of added(oldRound.items?.events, round.items?.events)) {
        if (event.kind === 'death') continue;
        const description = describeItemEvent(event, next, locationName);
        push(description.title, description.body, ['interrupted', 'ineffective'].includes(event.status) ? 'attention' : 'info', PUBLIC, true,
          event.itemId === 'weapon' ? 'weapon' : 'item', 'action', false, event.cornerId,
          { noticeOnly: event.status === 'declared' || event.status === 'triggered' && event.kind !== 'item_answer' });
      }
      const deaths = added(oldRound.deathEvents, round.deathEvents);
      for (const death of deaths) {
        const me = death.userId === next.you;
        push(me ? '你已死亡，转为箱人' : `${playerName(next, death.userId)}已死亡，转为箱人`,
          `死亡位置：${locationName(death.cornerId)}。技能牌已消失，随身标志按继承提示交付。这是死亡时的公开位置，之后潜伏仍保密。`,
          'danger', PUBLIC, true, 'death', 'action', false, death.cornerId);
      }

      for (const notebook of added(oldRound.notebooks, round.notebooks)) {
        if (newFinding && resolution.token.type === 'notebook' && resolution.token.id === notebook.id) continue;
        push(`手记${notebook.number ?? ''}已公开`, tokenDescription(notebook), 'info', PUBLIC, true, 'notebook');
      }
      for (const discovery of (round.publicDiscoveries || []).slice(oldRound.publicDiscoveries?.length || 0)) {
        const author = playerName(next, discovery.playerId);
        const token = tokenName(discovery.token);
        const peer = discovery.playerId !== next.you;
        const location = discovery.cornerId ? `发现时的位置为 ${locationName(discovery.cornerId)}。` : '';
        push(`${author}公开了${token}`, `${location}${tokenDescription(discovery.token)} 这是玩家主动公开的当时信息。`,
          'info', PUBLIC, !peer, tokenSymbol(discovery.token), 'public', false, discovery.cornerId,
          { banner: peer, ...(discovery.cornerId ? { record: `${author}曾在此发现${token}（第${discovery.cycle}轮公开）` } : {}) });
      }
      if (round.powers?.announcement && changed(oldRound.powers?.announcement, round.powers.announcement)) {
        push(`哭喊指向${roomName(next, round.powers.announcement.roomId)}`, '地图已标记宣告房间，保留至下一次箱娃阶段开始。', 'attention', PUBLIC, true);
      }
      const notice = round.powers?.activationNotice;
      const noticeCount = (notice?.serial ?? 0) - (oldRound.powers?.activationNotice?.serial ?? 0);
      const announced = noticeCount > 0;
      const ownActivation = round.hako?.playerId === next.you ? round.powers?.lastActivation : null;
      if (announced && (!ownActivation || ownActivation.powerId < 5 || noticeCount > 1)) {
        push('箱娃发动了能力', `${noticeCount > 1 ? `期间共发动了${noticeCount}次能力。` : ''}本次能力的名称未公开，请查看当前操作提示。`, 'attention', PUBLIC, true, 'power');
      }
      if (ownActivation && (announced && ownActivation.powerId >= 5 || changed(oldRound.powers?.lastActivation, ownActivation))) {
        push(`箱娃发动了${powerName(ownActivation)}`, '请查看当前操作提示，按能力效果继续结算。',
          'attention', PRIVATE, ownActivation.powerId >= 5, 'power');
      }
      if (!oldRound.safe?.opened && round.safe?.opened) push('保险箱已打开', '钥匙已取出，携带钥匙找到隐藏出口即可逃脱。', 'success', PUBLIC, true, 'key');

      const incoming = added(oldRound.exchangeOffers, round.exchangeOffers).filter(offer => offer.targetId === next.you);
      for (const offer of incoming) {
        const pieces = [...(offer.giveTokens || []).map(tokenName), ...(offer.giveItems || []).map(item => item.name)];
        const kind = offer.requestTokenIds?.length || offer.requestItemIds?.length ? '交换' : '赠送';
        push(`${playerName(next, offer.fromId)}向你提出${kind}`, pieces.length ? `对方愿意交出${pieces.join('、')}。可前往行动页接受或拒绝。` : '可前往行动页查看物品并回应。', 'attention', PRIVATE, false, 'event', 'action');
      }
      if ((oldRound.exchangeOffers || []).some(offer => !round.exchangeOffers?.some(current => current.id === offer.id))) {
        push('交换请求已处理', '请查看当前随身物品，已完成的交换会立即更新库存。', 'info', PRIVATE);
      }
      const walkie = round.result ? null : round.walkie;
      const oldWalkie = oldRound.walkie;
      if (walkie?.pairRequest?.targetId === next.you && walkie.pairRequest.id !== oldWalkie?.pairRequest?.id) {
        push(`${playerName(next, walkie.pairRequest.fromId)}邀请你配对对讲机`, '接受后领取伴机，本局不能更换同伴。请在当前操作中接受或拒绝。', 'attention', PRIVATE, true, 'item', 'action', true);
      }
      if (walkie?.showRequest && walkie.showRequest.id !== oldWalkie?.showRequest?.id) {
        const partner = walkie.showRequest.fromId === next.you ? walkie.showRequest.targetId : walkie.showRequest.fromId;
        push(`请确认与${playerName(next, partner)}互看标志`, '选择愿意展示的标志并确认；双方确认前不会互相看到内容。', 'attention', PRIVATE, true, 'item', 'action', true);
      }
      if (walkie?.lastShow && walkie.lastShow.id !== oldWalkie?.lastShow?.id) {
        const shown = walkie.lastShow.tokens.map(tokenName);
        push(`${playerName(next, walkie.lastShow.fromId)}通过对讲机向你展示`, shown.length
          ? `本次展示：${shown.join('、')}。这是当时的私密记录，不跟随后续库存变化。` : '同伴本次没有选择展示标志。', 'info', PRIVATE, true, 'item');
      }
      const canRespond = !round.result && round.interruption?.canRespond;
      if (canRespond && !oldRound.interruption?.canRespond) push('请回应灭火器窗口', '你可以使用灭火器打断，或选择放弃；其他玩家正在等待你的回应。', 'attention', PRIVATE, true, 'event', 'action', true);
      if (!round.result && round.pendingAction && changed(oldRound.pendingAction, round.pendingAction)) {
        if (round.hako?.playerId === next.you) {
          push('请确认访问者行动', '访问者已声明行动。请前往当前步骤，按现有时机选择打断或确认。', 'attention', PRIVATE, true, 'event', 'action', true);
        } else if (!events.some(event => event.noticeOnly)) {
          const pending = round.pendingAction;
          const name = playerName(next, pending.playerId);
          const kind = { move: '移动', peek: '窥探', item: '使用道具' }[pending.type] || '行动';
          push(`${name}声明${kind}`, '正在等待箱娃确认。', 'info', PUBLIC, false, 'event', 'action', false, null, { noticeOnly: true });
        }
      }
      if (!round.result && round.silent?.turnPlayerId === next.you && round.phase === 'visitor_reveal'
          && (oldRound.silent?.turnPlayerId !== next.you || oldRound.phase !== 'visitor_reveal')) {
        push('轮到你了', '先翻开无声标志，或按规则持牌跳过。', 'attention', PRIVATE, false, 'turn');
      }
      if (oldRound.silent && round.silent && oldRound.silent.cycle === round.silent.cycle && !round.result) {
        const card = round.silent.cards?.find((card, i) => card.status === 'up' && oldRound.silent.cards?.[i]?.status !== 'up');
        if (card && Number.isInteger(card.number)) push(`翻出 ${card.number} · 累计 ${round.silent.total} / 10`,
          '无声标志已经翻开。', 'info', PUBLIC, false, 'turn', 'action', false, null, { noticeOnly: true, revealedNumber: card.number });
      }
      for (const visitor of round.visitors || []) {
        const prior = oldRound.visitors?.find(player => player.id === visitor.id);
        if (!round.result && prior?.roomId && visitor.roomId && prior.roomId !== visitor.roomId
            && visitor.status === 'alive' && prior.status === 'alive') {
          push(`${playerName(next, visitor.id)}进入${roomName(next, visitor.roomId)}`, '访问者已完成移动。',
            'info', PUBLIC, false, 'event', 'action', false, null, { noticeOnly: true });
        }
      }
      if (round.phase === 'hako_phase' && oldRound.phase !== 'hako_phase' && !round.resolution && !round.result) {
        push(round.hako?.playerId === next.you ? '轮到箱娃行动' : '进入箱娃阶段',
          round.hako?.playerId === next.you ? '先决定是否哭喊，再设置或回收能力，最后移动潜伏。' : '等待箱娃完成哭喊、能力及潜伏；你可以查看地图和已知信息。', 'info', PUBLIC, false, 'turn');
      }

      if (newFinding) {
        const notebook = resolution.token.type === 'notebook';
        push(notebook ? `发现${tokenName(resolution.token)} · 已自动公开` : `你发现了${tokenName(resolution.token)}`,
          notebook ? `${tokenDescription(resolution.token)} 下一步：选择补位方式，并完成当前可用的道具选择。`
            : `${locationName(resolution.cornerId)}：${tokenDescription(resolution.token)} 这是你的私密窥探结果；请前往当前步骤决定如何处理。`,
          'success', notebook ? '手记内容全员可见；发现位置不公开' : PRIVATE, true, tokenSymbol(resolution.token), 'action', true,
          notebook ? null : resolution.cornerId);
      }
      if (resolution?.kind === 'forced_peek' && oldRound.resolution?.kind !== 'forced_peek') {
        push('你的行动被改为强制窥探', '请选择当前房间内的一个角落，随后按窥探结果结算。', 'attention', PRIVATE, true, 'event', 'action', true);
      }
      if (['item_answer', 'inheritance'].includes(resolution?.kind) && resolution.playerId === next.you
          && (oldRound.resolution?.kind !== resolution.kind || oldRound.resolution?.playerId !== resolution.playerId)) {
        push(resolution.kind === 'inheritance' ? '请选择遗物接收人' : '请回答道具询问',
          resolution.kind === 'inheritance' ? '技能牌已移出游戏，请将全部随身标志交给一名存活访问者，再继续箱人流程。' : '访问者正在等待回答，请前往当前步骤选择可用答案。',
          'attention', PRIVATE, true, 'event', 'action', true);
      }
      if (round.items?.result && changed(oldRound.items?.result, round.items.result)) {
        const card = round.items.result.card;
        push(card ? `手机查看：${powerName(card)}` : '道具结果已更新', card ? `${card.description} 这是所见卡面，不表示能力已设置或生效。` : '查看你的道具结果，具体内容仅你可见。', 'info', PRIVATE, true, card ? 'power' : 'item', 'inventory');
      }
      const sharedEntries = value => Array.isArray(value) ? value : value ? [value] : [];
      const oldShared = sharedEntries(oldRound.sharedTokens);
      for (const shared of sharedEntries(round.sharedTokens)) {
        const completedSafeAttempt = shared.kind === 'safe_result' && oldRound.resolution?.kind === 'safe' && !round.resolution;
        if (!completedSafeAttempt && oldShared.some(old => !changed(old, shared))) continue;
        if (['shown_token', 'shown_possession'].includes(shared.kind)) {
          push(`${playerName(next, shared.fromId)}向你展示了${shared.item ? shared.item.name : tokenName(shared.token)}`,
            `${shared.item ? shared.item.description || '对方持有这张道具。' : tokenDescription(shared.token)} 仅你收到这次展示。`,
            'info', PRIVATE, true, shared.item ? 'item' : tokenSymbol(shared.token));
        } else if (shared.kind === 'safe_result') push(shared.correct ? '保险箱尝试正确' : '保险箱尝试未成功', shared.usedStethoscope ? shared.correct ? '听诊器确认的正确数字已公开，可在保险箱信息中查看。' : '听诊器已完成本次尝试，未公开新的正确数字。' : '请按当前保险箱状态继续探索。', shared.correct ? 'success' : 'attention', PRIVATE, true, 'password');
      }

      const lastDraw = round.powers?.lastDraw;
      if (lastDraw && changed(oldRound.powers?.lastDraw, lastDraw)) {
        const names = (lastDraw.cards || []).map(id => powerName(round.powers.hand?.find(card => card.id === id) || id)).join('、');
        if (lastDraw.kind === 'returned') push('哭喊未获得新能力', `抽到${names}，对应手记尚未公开，已放回牌库底。`, 'attention', PRIVATE, false, 'power', 'inventory');
        else if (lastDraw.kind === 'despair_locked') push('绝望时刻尚未到来', '未到第10次哭喊，本次抽到的绝望时刻已放回牌库底，没有获得新能力。', 'attention', PRIVATE, false, 'power', 'inventory');
        else if (lastDraw.kind === 'empty_deck') push('能力牌库已空', '这次哭喊没有抽到能力牌。', 'info', PRIVATE, false, 'power', 'inventory');
        else push(lastDraw.kind === 'despair' ? '绝望时刻：获得新能力' : `获得了${names}`, lastDraw.kind === 'despair'
          ? `${names}已加入手牌，可绕过手记数量门槛。` : '能力已加入你的手牌，可在能力栏中查看和设置。', 'success', PRIVATE, lastDraw.kind === 'despair', 'power', 'inventory');
      } else {
        const ownedPowers = [...(oldRound.powers?.hand || []), ...(oldRound.powers?.slots || []).flatMap(slot => slot.card ? [slot.card] : [])];
        for (const card of added(ownedPowers, round.powers?.hand)) push(`获得了${powerName(card)}`, card.description || '能力已加入你的手牌。', 'success', PRIVATE, false, 'power', 'inventory');
      }
      for (const key of ['tokens', 'items']) {
        for (const piece of added(oldRound.inventory?.[key], round.inventory?.[key])) {
          const important = key === 'tokens' && ['key', 'password', 'weakness_clue'].includes(piece.type);
          push(`获得了${key === 'tokens' ? tokenName(piece) : piece.name || '道具'}`, `${key === 'tokens' ? tokenDescription(piece) : piece.description || '道具已加入你的随身物品。'} 可在“我的物品”中回看。`, 'success', PRIVATE, important, key === 'tokens' ? tokenSymbol(piece) : 'item', 'inventory');
        }
        if (!died) for (const piece of added(round.inventory?.[key], oldRound.inventory?.[key])) {
          push(`随身物品移出：${key === 'tokens' ? tokenName(piece) : piece.name || '道具'}`,
            '物品已按本次操作移出库存，请以当前随身物品为准。', 'info', PRIVATE, false, key === 'tokens' ? tokenSymbol(piece) : 'item');
        }
      }
      for (const visitor of round.visitors || []) {
        const old = oldRound.visitors?.find(player => player.id === visitor.id);
        if (!old || old.status === visitor.status || visitor.status === 'alive') continue;
        const me = visitor.id === next.you;
        const banished = visitor.status === 'banished';
        if (!banished && deaths.some(event => event.userId === visitor.id)) continue;
        push(me ? banished ? '你已被讨伐' : '你已死亡，转为箱人' : `${playerName(next, visitor.id)}${banished ? '已被讨伐' : '已死亡，转为箱人'}`,
          round.result ? '本局已结束，请查看最终结局与复盘。' : me ? banished ? '你已无法继续潜伏，仍可查看公开进度。'
            : resolution?.kind === 'inheritance' && resolution.playerId === next.you
              ? '请先选择一名存活访问者交付全部遗物标志，再按当前步骤继续。'
              : '你仍可在箱娃阶段作为箱人移动和潜伏，请查看新的操作提示。'
            : '玩家状态已更新，具体潜伏位置继续保密。', 'danger', PUBLIC, true, 'death');
      }
      if (round.result && changed(oldRound.result, round.result)) push(`${round.result.winner === 'visitors' ? '访问者' : '箱娃'}获胜`,
        /[\u4e00-\u9fff]/.test(round.result.reason || '') ? round.result.reason : '本局已结束，可回看地图、物品和事件。', 'success', PUBLIC, true, 'victory', 'review');
      return finish();
    },
  };
}
