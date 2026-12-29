const fixed = new Set(['tripod_timer_shot', 'wide_environment_shot']);
const phone = /(?:拿|握|举|持|托|抓|用).{0,5}手机/;
const both = /(?:双手|两只手|两手|双臂|两臂)/;

export function handUse(text = '') {
  const s = String(text).replace(/\s/g, '').replace(/(?:不要|不用|无需|别用|避免|禁止|不)(?:用)?(?:双手|两只手|两手)[^，。；,]*/g, '');
  const clauses = s.split(/[，。；,]/);
  const holdsPhone = clauses.some(c => phone.test(c));
  const explicit = clauses.find(c => both.test(c) && !phone.test(c) &&
    /捧|捏|握|抱|端|托|放|搭|拿|举|比|藏|背|交|扶|拉|撑|捂|抓|合十|画外|画面外|出镜/.test(c));
  const pair = /(?:左手.*右手|右手.*左手|一(?:只)?手.*另一(?:只)?手)/.test(s);
  const single = /(?:单手|一只手|一手|左手|右手)/.test(s);
  const occupied = Boolean(explicit || (!holdsPhone && (pair || !single &&
    /(?:怀抱|抱着|抱住)(?:.{0,5})?(?:抱枕|枕头)|双手比心/.test(s))));
  return { occupied, holdsPhone, explicit };
}

export function planShot(request, intent) {
  const original = request.cameraAngle || 'high_angle_selfie';
  const action = request.customPose || request.pose || '';
  const use = handUse(action);
  const requested = handUse(request.userMessage);
  const handBusy = use.occupied || requested.occupied;
  const busy = handBusy || intent.avoidHands || intent.handPose === 'behind_back';
  // Resolve camera support before composing the prompt. Sides are anatomical.
  const text = [action, request.userMessage].filter(Boolean).join('。');
  const nearHead = /(?:拨|撩|拢|捋|理|摸|挽).{0,6}(?:发|刘海)|扶额|扶头|托腮|撑头|揉眼|揉脸|枕着手/.test(text);
  const stretch = /伸.{0,3}懒腰|舒展双臂|伸展双臂/.test(text);
  const reclining = /躺|卧在|侧卧|枕边|靠在枕/.test(text);
  const namedPhone = text.match(/([左右])手(?:正|轻轻)?(?:握|拿|举|持|托|抓).{0,4}手机/);
  const sameSide = namedPhone && [...text.matchAll(/([左右])手(?:轻轻)?(?:拨|撩|托腮|扶额|摸头|揉眼|捋|撑头)/g)]
    .some(m => m[1] === namedPhone[1]);
  const fixedPose = !use.holdsPhone && !requested.holdsPhone &&
    ((nearHead && (stretch || reclining)) || (stretch && /双臂|双手|两臂|两手/.test(text)));
  const camera = (busy || fixedPose) && !fixed.has(original) ? 'tripod_timer_shot' : original;
  const remote = fixed.has(camera);
  const mirror = camera === 'mirror_selfie';
  const pose = remote ? action.replace(/(?:正对镜头|前置|手持|对镜)?自拍(?:角度|视角)?/g, '定时拍摄') : action;
  const relative = nearHead && !remote ? '持机侧与触碰头部的一侧相反。' : '';
  const resting = fixedPose && nearHead && !busy && !/左手|右手/.test(text)
    ? '一手在头侧，另一条手臂沿身体自然放松，伸展仅体现于肩背。' : '';

  const framing = remote
    ? camera === 'wide_environment_shot'
      ? ['远景全身，固定机位，双手按动作安排', 'Fixed distant full-body view, hands follow the pose']
      : [resting + '固定机位定时拍摄，取景覆盖动作和道具，双手按动作安排', 'Fixed timer camera, frame the action and props']
    : mirror ? [relative + '镜中可见手持手机，手臂自然弯曲', 'Phone visible in mirror, arm bent naturally']
    : [relative + '持机手与手机在画外，前臂只在边缘露出一小截，另一只手按动作安排', 'Phone and holding hand off frame, only a short forearm at the edge'];
  return { original, camera, remote, mirror, pose, framing, busy,
    fixedPose, reclining, conflict: Boolean(sameSide) || (busy && (use.holdsPhone || requested.holdsPhone)) || (remote && /举着手机自拍|手持手机自拍/.test(action)),
    eyeLevel: remote && original === 'front_selfie' };
}

// Legacy profile files mix optical instructions into body proportions.
export function identityOnly(value) {
  return value?.replace(/[;；]\s*(?:do NOT enlarge body parts|不要因(?:为)?(?:自拍)?近景放大|伸出的手臂|自拍的手臂)[^;；]*/gi, '').trim();
}
