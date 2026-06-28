chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('edge://') || tab.url.startsWith('about:')) {
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (typeof window.__QA_LOADED === 'undefined') {
          window.__QA_LOADED = false;
        }
      }
    });

    const isLoaded = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__QA_LOADED
    });

    if (!isLoaded[0].result) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['qa_data.js']
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => { window.__QA_LOADED = true; }
      });
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: markCorrectAnswers
    });

  } catch (e) {
    console.warn('Exam Helper: skipped tab -', e.message);
  }
});

function markCorrectAnswers() {

  // ── 1. NORMALIZE ──────────────────────────────────────────────────────────
  // Step 1: glue decimal numbers before stripping punctuation
  //   "3,0" → "3_0",  "5.0" → "5_0"  so they survive as one token
  // Step 2: unify all apostrophe/quote variants
  // Step 3: remove remaining punctuation
  function normalize(text) {
    return text
      // Glue decimal / fractional numbers so comma/dot inside digits is preserved
      // e.g.  3,0  5.5  12,5  →  3_0  5_5  12_5
      .replace(/(\d)[,\.](\d)/g, '$1_$2')
      // Unify all apostrophe variants → remove (they're word-internal in Uzbek)
      .replace(/[\u2018\u2019\u02BC\u0060\u00B4\u0027]/g, '')
      // Unify quote/dash variants → space
      .replace(/[\u201C\u201D\u00AB\u00BB\u2013\u2014\u0022]/g, ' ')
      // Remove remaining punctuation
      .replace(/[,;\.!?\-\(\):\/\\]+/g, ' ')
      .replace(/\s+/g, ' ')
      .toLowerCase()
      .trim();
  }

  // ── 2. TOKENIZE ───────────────────────────────────────────────────────────
  // Keep single digits and short numbers — they are meaningful in answers!
  // Only drop truly empty tokens.
  function tokenize(text) {
    return normalize(text)
      .split(' ')
      .filter(w => w.length >= 1)
      // Keep all tokens, but for word-overlap scoring treat length-1 tokens
      // (single letters) as low-value — handled by IDF naturally
      ;
  }

  // ── 3. BUILD IDF ──────────────────────────────────────────────────────────
  function buildIDF(questions) {
    const df = {};
    for (const q of questions) {
      const unique = new Set(tokenize(q));
      for (const w of unique) df[w] = (df[w] || 0) + 1;
    }
    const N = questions.length;
    const idf = {};
    for (const [w, count] of Object.entries(df)) {
      idf[w] = Math.log((N + 1) / (count + 1)) + 1;
    }
    return idf;
  }

  // ── 4. SCORE question similarity ─────────────────────────────────────────
  function scoreSimilarity(pageTokens, storedTokens, idf) {
    if (pageTokens.length === 0 || storedTokens.length === 0) return 0;

    const pageSet = new Set(pageTokens);
    const storedSet = new Set(storedTokens);

    let sharedWeight = 0;
    let totalWeight = 0;

    for (const w of storedSet) {
      const weight = idf[w] || 1;
      totalWeight += weight;
      if (pageSet.has(w)) {
        sharedWeight += weight;
      } else {
        // Partial substring match for long words only (>= 5 chars)
        // Short tokens like "12" "mgs" must match exactly
        const partialMatch = w.length >= 5 && pageTokens.some(pw =>
          pw.length >= 5 && (pw.includes(w) || w.includes(pw))
        );
        if (partialMatch) sharedWeight += weight * 0.7;
      }
    }

    const extraPageWords = pageTokens.filter(w => !storedSet.has(w)).length;
    const extraPenalty = Math.max(0, 1 - (extraPageWords / (pageTokens.length + 1)) * 0.3);

    return (sharedWeight / totalWeight) * extraPenalty;
  }

  // ── 5. FIND BEST MATCHING QUESTION ───────────────────────────────────────
  function findBestMatch(pageText, normalizedQA, idf, THRESHOLD) {
    const pageTokens = tokenize(pageText);
    if (pageTokens.length < 2) return null;

    let bestScore = THRESHOLD;
    let bestAnswer = null;
    let secondBestScore = 0;

    for (const [normQ, normA] of Object.entries(normalizedQA)) {
      const storedTokens = tokenize(normQ);
      const s = scoreSimilarity(pageTokens, storedTokens, idf);
      if (s > bestScore) {
        secondBestScore = bestScore;
        bestScore = s;
        bestAnswer = normA;
      } else if (s > secondBestScore) {
        secondBestScore = s;
      }
    }

    if (bestScore - secondBestScore < 0.05 && bestScore < 0.80) return null;
    return bestAnswer;
  }

  // ── 6. ANSWER MATCH ───────────────────────────────────────────────────────
  // Uses Jaccard similarity (intersection/union) so that answers differing by
  // even ONE key word (e.g. "bir" vs "turli", "7" vs "12") are rejected.
  // Short tokens (numbers, units ≤3 chars) require exact match only.
  // Long words (≥6 chars) allow substring match for minor morphology diffs.
  function answerMatches(pageAnsText, correctAns) {
    const pNorm = normalize(pageAnsText);
    const cNorm = normalize(correctAns);
    if (pNorm.length === 0 || cNorm.length === 0) return false;

    // Exact normalized match
    if (pNorm === cNorm) return true;

    const pTokens = tokenize(pageAnsText);
    const cTokens = tokenize(correctAns);
    if (pTokens.length === 0 || cTokens.length === 0) return false;

    // Short correct answers (<=3 tokens, e.g. "Xa", "4", "8", "5,0 MGs"):
    // Budget rules:
    //   - 1-token answers (e.g. "8"): allow +6 extra page tokens so an answer embedded
    //     in a short phrase ("Kamida 8 ta kesim") is still found.
    //   - 2-3-token answers: allow only +1 extra token to prevent "Tushuvchi va kondalang
    //     yogon ichakka" (5 tokens) matching correct "kondalang yogon ichakka" (3 tokens).
    //     The +1 budget still covers option-label prefixes like "A)", "1.", "a)".
    // +6 for single numeric tokens (e.g. "8") — may appear inside a phrase like "Kamida 8 ta".
    // +3 for single word tokens (e.g. "Xa") — only allow label prefixes, not full sentences.
    // +1 for 2-3 token answers — only allow a single label prefix token.
    const shortBudget = cTokens.length === 1
      ? (/^\d+$/.test(cTokens[0]) ? 6 : 3)
      : 1;
    if (cTokens.length <= 3 && pTokens.length <= cTokens.length + shortBudget) {
      const pm2 = new Array(pTokens.length).fill(false);
      let ic2 = 0;
      for (const cw of cTokens) {
        const idx = pTokens.findIndex((pw, i) => !pm2[i] && tokMatch(pw, cw));
        if (idx !== -1) { pm2[idx] = true; ic2++; }
      }
      if (ic2 === cTokens.length) return true;
    }

    // Containment at TOKEN level only (not raw string) when lengths are close.
    // Raw-string containment caused "60 daraja".includes("0 daraja") = true (digit substring bug).
    // Token containment: all tokens of the shorter side must appear in the longer side,
    // AND for long answers (>=4 tokens) the word order must be similar (orderSim >= 0.6)
    // to prevent anagram-like mismatches (same tokens, reversed order).
    const lenRatio = pTokens.length / cTokens.length;
    if (lenRatio >= 0.95 && lenRatio <= 1.30) {
      const [shorter, longer] = pTokens.length <= cTokens.length
        ? [pTokens, cTokens] : [cTokens, pTokens];
      const longerSet = new Set(longer);
      if (shorter.every(w => longerSet.has(w))) {
        // For long answers also require word order similarity to reject anagrams
        if (shorter.length < 4 || orderSimilarity(pTokens, cTokens) >= 0.80) return true;
      }
    }

    // Token-level match: exact for short tokens, substring for long words
    function tokMatch(a, b) {
      if (a === b) return true;
      // Substring match only when lengths are close (longer ≤ 1.4× shorter)
      // Prevents "fazali"(6) matching "monofazali"(10): ratio = 10/6 = 1.67 > 1.4 → rejected
      if (a.length >= 6 && b.length >= 6) {
        const longer = a.length >= b.length ? a : b;
        const shorter = a.length >= b.length ? b : a;
        if (longer.length / shorter.length <= 1.4 && longer.includes(shorter)) return true;
      }
      return false;
    }

    // Count intersection using greedy one-to-one matching
    let intersectionCount = 0;
    const pMatched = new Array(pTokens.length).fill(false);
    for (const cw of cTokens) {
      const idx = pTokens.findIndex((pw, i) => !pMatched[i] && tokMatch(cw, pw));
      if (idx !== -1) { pMatched[idx] = true; intersectionCount++; }
    }

    // Jaccard: intersection / union (symmetric — penalises both missing and extra tokens)
    const unionCount = pTokens.length + cTokens.length - intersectionCount;
    const jaccard = intersectionCount / unionCount;

    // Recall: how much of the correct answer is covered by page answer
    const recall = intersectionCount / cTokens.length;

    // Word-order check: penalise anagram-like matches where same tokens appear
    // in very different order. Compute average positional displacement (0=same, 1=reversed).
    function orderSimilarity(pTokens, cTokens) {
      // Build position map for page tokens
      const pPos = {};
      pTokens.forEach((w, i) => { if (!(w in pPos)) pPos[w] = i / Math.max(pTokens.length - 1, 1); });
      const cN = Math.max(cTokens.length - 1, 1);
      let disp = 0, count = 0;
      cTokens.forEach((w, ci) => {
        if (w in pPos) {
          disp += Math.abs(pPos[w] - ci / cN);
          count++;
        }
      });
      return count > 0 ? 1 - disp / count : 1;
    }

    // Both must be high: jaccard catches same-length answers with 1 wrong word,
    // recall ensures the correct answer is well-represented even if page has extra words.
    // Order penalty: if tokens are almost identical (jaccard≥0.88) but order differs,
    // reduce effective jaccard — catches anagram-like answers.
    const orderSim = orderSimilarity(pTokens, cTokens);
    const effectiveJaccard = jaccard * (intersectionCount >= 4 ? Math.max(0.6, orderSim) : 1);
    return effectiveJaccard >= 0.88 && recall >= 0.85;
  }

  // ── 7. MAIN ───────────────────────────────────────────────────────────────
  const normalizedQA = {};
  for (const [q, a] of Object.entries(QA_DATA)) {
    normalizedQA[normalize(q)] = normalize(a);
  }

  const idf = buildIDF(Object.keys(normalizedQA));
  const THRESHOLD = 0.50;

  const textBlocks = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length === 0 && el.textContent.trim().length > 2) {
      textBlocks.push(el);
    }
  }

  for (let i = 0; i < textBlocks.length; i++) {
    const qText = textBlocks[i].textContent.trim();
    const matchedAnswer = findBestMatch(qText, normalizedQA, idf, THRESHOLD);
    if (!matchedAnswer) continue;

    for (let j = i + 1; j < Math.min(i + 15, textBlocks.length); j++) {
      const ansText = textBlocks[j].textContent.trim();
      const normAns = normalize(ansText);
      if (normAns.length > 120 && j > i + 2) break;

      if (answerMatches(ansText, matchedAnswer)) {
        const el = textBlocks[j];
        if (!el.dataset.examMarked) {
          el.dataset.examMarked = '1';
          const plus = document.createElement('span');
          plus.textContent = ' +';
          plus.style.cssText = 'color:#00cc44;font-weight:bold;font-size:1.1em;margin-left:4px;';
          el.appendChild(plus);
        }
        break;
      }
    }
  }
}
