(() => {
  'use strict';

  // ===== DOM =====
  const editMode = document.getElementById('edit-mode');
  const readMode = document.getElementById('read-mode');
  const scriptInput = document.getElementById('script-input');
  const fontSlider = document.getElementById('font-size-slider');
  const fontLabel = document.getElementById('font-size-label');
  const btnStart = document.getElementById('btn-start');
  const btnStop = document.getElementById('btn-stop');
  const btnPause = document.getElementById('btn-pause');
  const progressText = document.getElementById('progress-text');
  const progressFill = document.getElementById('progress-fill');
  const micStatus = document.getElementById('mic-status');
  const container = document.getElementById('teleprompter-container');
  const textEl = document.getElementById('teleprompter-text');
  const browserWarning = document.getElementById('browser-warning');

  // ===== State =====
  let chars = [];       // 文案字符数组（纯文字，不含空白）
  let spans = [];       // 对应的 span 元素
  let currentPos = 0;   // 当前朗读位置
  let recognition = null;
  let isPaused = false;
  let fontSize = 36;

  // ===== 浏览器兼容检查 =====
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    browserWarning.style.display = 'block';
    btnStart.disabled = true;
  }

  // ===== 字体大小控制 =====
  fontSlider.addEventListener('input', () => {
    fontSize = parseInt(fontSlider.value);
    fontLabel.textContent = fontSize + 'px';
  });

  // ===== 文案渲染：拆字符 → span =====
  function renderScript(text) {
    textEl.innerHTML = '';
    chars = [];
    spans = [];
    currentPos = 0;

    // 保留换行结构，逐字符包裹
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n') {
        textEl.appendChild(document.createElement('br'));
        continue;
      }
      // 空格和标点也渲染，但只有实际文字参与匹配
      const span = document.createElement('span');
      span.textContent = ch;
      span.className = 'char-unread';
      textEl.appendChild(span);

      // 标点和空格也加入数组，方便位置对应
      chars.push(ch);
      spans.push(span);
    }

    textEl.style.fontSize = fontSize + 'px';
    buildCleanScript();
    updateHighlight();
  }

  // ===== 高亮更新 =====
  function updateHighlight() {
    const highlightWindow = 5; // 当前位置高亮字数
    for (let i = 0; i < spans.length; i++) {
      if (i < currentPos) {
        spans[i].className = 'char-read';
      } else if (i < currentPos + highlightWindow) {
        spans[i].className = 'char-current';
      } else {
        spans[i].className = 'char-unread';
      }
    }
    updateProgress();
    scrollToCurrentPos();
  }

  // ===== 进度更新 =====
  function updateProgress() {
    if (chars.length === 0) return;
    const pct = Math.round((currentPos / chars.length) * 100);
    progressText.textContent = pct + '%';
    progressFill.style.width = pct + '%';
  }

  // ===== 自动滚动：当前位置保持屏幕中央 =====
  function scrollToCurrentPos() {
    if (currentPos >= spans.length) return;
    const span = spans[Math.min(currentPos, spans.length - 1)];
    const containerRect = container.getBoundingClientRect();
    const spanRect = span.getBoundingClientRect();
    const offset = spanRect.top - containerRect.top - containerRect.height / 2;
    container.scrollBy({ top: offset, behavior: 'smooth' });
  }

  // ===== 预处理：构建纯文字序列用于匹配 =====
  let scriptClean = []; // 去标点后的字符
  let scriptMap = [];   // scriptClean[i] → chars 中的原始索引
  const PUNCT_RE = /[\s，。、！？：；""''（）《》【】,.!?:;\-\u3000\u200b]/g;

  function buildCleanScript() {
    scriptClean = [];
    scriptMap = [];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i].replace(PUNCT_RE, '');
      if (c) {
        scriptClean.push(c);
        scriptMap.push(i);
      }
    }
  }

  // 找到 scriptClean 中第一个 >= charIdx 的位置
  function cleanIndexFrom(charIdx) {
    for (let i = 0; i < scriptMap.length; i++) {
      if (scriptMap[i] >= charIdx) return i;
    }
    return scriptMap.length;
  }

  // ===== 语音匹配核心算法 =====
  function matchSpeech(transcript) {
    if (!transcript || isPaused) return;

    const clean = transcript.replace(PUNCT_RE, '');
    if (clean.length === 0) return;

    // 取末尾片段匹配（多种长度都试）
    const attempts = [3, 6, 10, 15];
    let bestCandidate = null; // { pos, tailLen, score, adjustedScore }

    // 搜索窗口：往回2个字，往前最多30个字
    const curCleanIdx = cleanIndexFrom(currentPos);
    const searchStart = cleanIndexFrom(Math.max(0, currentPos - 2));
    const searchEnd = Math.min(scriptClean.length, curCleanIdx + 30);

    for (const len of attempts) {
      if (clean.length < len) continue;
      const tail = clean.slice(-len);

      for (let i = searchStart; i <= searchEnd - tail.length; i++) {
        let matched = 0;
        for (let j = 0; j < tail.length; j++) {
          if (scriptClean[i + j] === tail[j]) matched++;
        }
        const rawScore = matched / tail.length;
        if (rawScore < 0.6) continue;

        // 计算跳跃距离（clean index 空间）
        const jumpDist = i - curCleanIdx;

        // 距离惩罚：跳得越远，需要的证据越强
        // 近处（0-5）无惩罚，5-15 轻微惩罚，15+ 重惩罚
        let distPenalty = 0;
        if (jumpDist > 15) distPenalty = 0.2;
        else if (jumpDist > 5) distPenalty = 0.05;

        // 短片段（3-4字）不允许大跳跃（>10字）
        if (len <= 4 && jumpDist > 10) continue;
        // 中等片段（6字）不允许超大跳跃（>20字）
        if (len <= 6 && jumpDist > 20) continue;

        // 综合评分：原始匹配率 + 长度加成 - 距离惩罚
        const lengthBonus = Math.min(len / 20, 0.3); // 越长越好，最多+0.3
        const adjustedScore = rawScore + lengthBonus - distPenalty;

        if (!bestCandidate || adjustedScore > bestCandidate.adjustedScore) {
          bestCandidate = { pos: i, tailLen: len, score: rawScore, adjustedScore };
        }
      }
    }

    if (bestCandidate && bestCandidate.score >= 0.6) {
      const newPos = scriptMap[bestCandidate.pos + bestCandidate.tailLen - 1] + 1;
      if (newPos > currentPos) {
        currentPos = newPos;
        updateHighlight();
      }
    }
  }

  // ===== 语音识别 =====
  function startRecognition() {
    if (!SpeechRecognition) return;

    recognition = new SpeechRecognition();
    recognition.lang = 'zh-CN';
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event) => {
      // 拼接所有已识别结果（包括 final 和 interim），保留完整上下文
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      matchSpeech(transcript);
    };

    recognition.onerror = (event) => {
      console.log('Speech error:', event.error);
      if (event.error === 'not-allowed') {
        micStatus.textContent = '🎤 麦克风被拒绝';
        micStatus.className = 'mic-off';
        return;
      }
      // 其他错误自动重启
      restartRecognition();
    };

    recognition.onend = () => {
      // Web Speech API 经常意外停止，自动重启
      if (!isPaused && readMode.style.display !== 'none') {
        restartRecognition();
      }
    };

    recognition.start();
    micStatus.textContent = '🎤 识别中';
    micStatus.className = 'mic-on';
  }

  function restartRecognition() {
    try {
      recognition.start();
      micStatus.textContent = '🎤 识别中';
      micStatus.className = 'mic-on';
    } catch (e) {
      // 可能还没完全停止，延迟重试
      setTimeout(() => {
        try {
          recognition.start();
          micStatus.textContent = '🎤 识别中';
          micStatus.className = 'mic-on';
        } catch (e2) {
          console.log('Restart failed:', e2);
        }
      }, 300);
    }
  }

  function stopRecognition() {
    if (recognition) {
      recognition.onend = null; // 防止自动重启
      recognition.abort();
      recognition = null;
    }
  }

  // ===== 按钮事件 =====

  // 开始朗读
  btnStart.addEventListener('click', () => {
    const text = scriptInput.value.trim();
    if (!text) {
      scriptInput.focus();
      return;
    }

    renderScript(text);
    editMode.style.display = 'none';
    readMode.style.display = 'flex';
    isPaused = false;
    startRecognition();
  });

  // 停止 → 回到编辑模式
  btnStop.addEventListener('click', () => {
    stopRecognition();
    readMode.style.display = 'none';
    editMode.style.display = 'flex';
    isPaused = false;
  });

  // 暂停/继续
  btnPause.addEventListener('click', () => {
    if (isPaused) {
      isPaused = false;
      btnPause.textContent = '暂停';
      restartRecognition();
    } else {
      isPaused = true;
      btnPause.textContent = '继续';
      if (recognition) {
        recognition.onend = null;
        recognition.abort();
      }
      micStatus.textContent = '🎤 已暂停';
      micStatus.className = 'mic-off';
    }
  });

  // 键盘快捷键
  document.addEventListener('keydown', (e) => {
    // 编辑模式下不拦截
    if (editMode.style.display !== 'none') return;

    if (e.key === 'Escape') {
      btnStop.click();
    } else if (e.code === 'Space') {
      e.preventDefault();
      btnPause.click();
    }
  });

})();
