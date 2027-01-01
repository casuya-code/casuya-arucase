/**
 * Public chatbot – viewport-fixed on all public routes, draggable to any corner.
 * Portaled to document.body so page scroll/transform never hides it.
 */
import { useState, useRef, useEffect, useCallback, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import { publicAPI } from '../../services/public';
import {
  FAB_SIZE,
  loadChatAnchor,
  saveChatAnchor,
  cornerToFabPosition,
  snapToCorner,
  clampFabPosition,
  panelPositionForCorner,
} from '../../utils/chatbotAnchor';
import { stripMarkdownForChat } from '../../utils/chatbotReplyFormat';
import { tokenizeChatLinks } from '../../utils/chatbotLinks';
import './Chatbot.css';

function purifyChatPlainText(raw, { stripMarkdown = false } = {}) {
  if (raw == null) return '';
  // eslint-disable-next-line no-control-regex
  let s = String(raw).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  s = DOMPurify.sanitize(s, { ALLOWED_TAGS: [], KEEP_CONTENT: true });
  if (stripMarkdown) s = stripMarkdownForChat(s);
  return s.trim();
}

/** Render plain chat text with URLs and emails as clickable links. */
function renderMessageContent(text) {
  return tokenizeChatLinks(text).map((token, index) =>
    token.type === 'link' ? (
      <a
        key={`chat-link-${index}`}
        className="chatbot-msg-link"
        href={token.href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {token.value}
      </a>
    ) : (
      token.value
    )
  );
}

/** Greeting by time of day (Tanzania - Africa/Dar_es_Salaam). */
function getChatbotWelcomeText() {
  const hour = parseInt(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Dar_es_Salaam',
      hour: 'numeric',
      hour12: false,
    })
      .formatToParts(new Date())
      .find((p) => p.type === 'hour')?.value ?? '12',
    10
  );
  let timeGreeting = 'Habari ya usiku';
  if (hour >= 5 && hour < 12) timeGreeting = 'Habari ya asubuhi';
  else if (hour >= 12 && hour < 18) timeGreeting = 'Habari ya mchana';
  else if (hour >= 18 && hour < 22) timeGreeting = 'Habari ya jioni';
  return `${timeGreeting}! Karibu ARUCASE. Niulize kuhusu ada, udahili, matokeo, tarehe ya kufungua shule au mawasiliano - kwa Kiswahili au Kiingereza.`;
}

/** Rough language check so UI error messages answer in the visitor's language. */
function isSwahiliText(text) {
  const t = String(text || '').toLowerCase();
  return /\b(ada|malipo|udahili|darasa|kidato|shule|seminari|habari|asante|tafadhali|naomba|je|gani|ngapi|wapi|lini|saa|tarehe|leo|matokeo|walimu|mawasiliano|simu|barua|pepe|mwanangu|mtoto|msaada)\b/.test(
    t
  );
}
const PANEL_W = 352;
const PANEL_H_EST = 420;
const DRAG_THRESHOLD = 6;

export default function Chatbot() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState(() => [
    { id: 0, role: 'bot', text: getChatbotWelcomeText() },
  ]);
  const messageIdRef = useRef(1);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [messageAction, setMessageAction] = useState(null); // { id, type: 'copy' | 'share' }
  const actionTimerRef = useRef(null);

  const flashMessageAction = useCallback((id, type) => {
    setMessageAction({ id, type });
    if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
    actionTimerRef.current = setTimeout(() => setMessageAction(null), 1800);
  }, []);

  useEffect(
    () => () => {
      if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
    },
    []
  );

  const copyText = useCallback(async (text) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall through to legacy copy */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }, []);

  const handleCopyMessage = useCallback(
    async (message) => {
      const ok = await copyText(message.text || '');
      if (ok) flashMessageAction(message.id, 'copy');
    },
    [copyText, flashMessageAction]
  );

  const handleShareMessage = useCallback(
    async (message) => {
      const text = message.text || '';
      try {
        if (navigator.share) {
          await navigator.share({ title: 'ARUCASE', text });
          flashMessageAction(message.id, 'share');
          return;
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
      const ok = await copyText(text);
      if (ok) flashMessageAction(message.id, 'share-copy');
    },
    [copyText, flashMessageAction]
  );

  // Keep the latest messages in a ref so sending does not depend on a stale closure.
  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const [anchor, setAnchor] = useState(() => loadChatAnchor());
  const [fabPos, setFabPos] = useState(() => {
    const a = loadChatAnchor();
    return cornerToFabPosition(a.corner);
  });
  const [panelPos, setPanelPos] = useState({ left: 0, top: 0 });

  const [fabDragging, setFabDragging] = useState(false);
  const [panelDragging, setPanelDragging] = useState(false);
  const fabDragRef = useRef({ moved: false, startX: 0, startY: 0, originX: 0, originY: 0 });
  const panelDragRef = useRef({ startX: 0, startY: 0, left: 0, top: 0 });

  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const panelRef = useRef(null);

  const updatePanelPos = useCallback(() => {
    const pos = panelPositionForCorner(anchor.corner, fabPos, PANEL_W, PANEL_H_EST);
    setPanelPos(pos);
  }, [anchor.corner, fabPos]);

  useLayoutEffect(() => {
    updatePanelPos();
  }, [updatePanelPos, open]);

  useEffect(() => {
    const onResize = () => {
      const next = cornerToFabPosition(anchor.corner);
      setFabPos(next);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [anchor.corner]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  };

  useEffect(() => {
    if (open) {
      scrollToBottom();
      inputRef.current?.focus();
    }
  }, [open, messages]);

  const sendText = useCallback(
    async (rawText) => {
      const text = purifyChatPlainText(rawText);
      if (!text || loading) return;
      setOpen(true);
      setInput('');
      const userId = messageIdRef.current++;
      setMessages((prev) => [...prev, { id: userId, role: 'user', text }]);
      setLoading(true);
      const history = messagesRef.current
        .filter((m) => m.id !== 0 && m.text)
        .slice(-8)
        .map((m) => ({ role: m.role === 'bot' ? 'assistant' : 'user', content: m.text }));
      const friendlyFallback = isSwahiliText(text)
        ? 'Samahani, sikuweza kupata jibu kwa sasa. Tafadhali jaribu tena, au wasiliana na ofisi kupitia ukurasa wa Mawasiliano.'
        : 'Sorry, I could not get an answer just now. Please try again, or reach the school through the Contact page.';
      try {
        const res = await publicAPI.chat(text, window.location.pathname, history);
        const rawReply = res.data?.reply || friendlyFallback;
        const reply = purifyChatPlainText(rawReply, { stripMarkdown: true }) || friendlyFallback;
        const botId = messageIdRef.current++;
        setMessages((prev) => [...prev, { id: botId, role: 'bot', text: reply }]);
      } catch (err) {
        const data = err.response?.data;
        const raw = data?.reply || friendlyFallback;
        const fallback = purifyChatPlainText(raw) || friendlyFallback;
        const botId = messageIdRef.current++;
        setMessages((prev) => [...prev, { id: botId, role: 'bot', text: fallback }]);
      } finally {
        setLoading(false);
      }
    },
    [loading]
  );

  const handleSend = (e) => {
    e?.preventDefault();
    sendText(input);
  };

  const applyAnchor = useCallback((nextAnchor, nextFabPos) => {
    setAnchor(nextAnchor);
    setFabPos(nextFabPos);
    saveChatAnchor(nextAnchor);
  }, []);

  const handleFabPointerDown = (e) => {
    if (e.button !== 0 && e.button !== undefined) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    fabDragRef.current = {
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: fabPos.x,
      originY: fabPos.y,
    };
    setFabDragging(true);
  };

  const handleFabPointerMove = (e) => {
    if (!fabDragging) return;
    const { startX, startY, originX, originY } = fabDragRef.current;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) {
      fabDragRef.current.moved = true;
    }
    const next = clampFabPosition(originX + dx, originY + dy);
    setFabPos(next);
  };

  const handleFabPointerUp = (e) => {
    if (!fabDragging) return;
    setFabDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!fabDragRef.current.moved) {
      setOpen((v) => !v);
      return;
    }
    const snapped = snapToCorner(fabPos.x, fabPos.y);
    applyAnchor({ corner: snapped.corner }, { x: snapped.x, y: snapped.y });
  };

  const handlePanelHeaderDown = (e) => {
    if (e.button !== 0 && e.button !== undefined) return;
    if (e.target.closest('.chatbot-close')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const panelEl = panelRef.current;
    panelDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      left: panelPos.left,
      top: panelPos.top,
      panelW: panelEl?.offsetWidth || PANEL_W,
      panelH: panelEl?.offsetHeight || PANEL_H_EST,
    };
    setPanelDragging(true);
  };

  useEffect(() => {
    if (!panelDragging) return;
    const onMove = (ev) => {
      const { startX, startY, left, top, panelW, panelH } = panelDragRef.current;
      const w = panelW || PANEL_W;
      const h = panelH || PANEL_H_EST;
      const maxX = window.innerWidth - w - 8;
      const maxY = window.innerHeight - h - 8;
      setPanelPos({
        left: Math.max(8, Math.min(maxX, left + (ev.clientX - startX))),
        top: Math.max(8, Math.min(maxY, top + (ev.clientY - startY))),
      });
    };
    const onUp = () => setPanelDragging(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [panelDragging]);

  const widget = (
    <div className="chatbot-widget" aria-hidden={false}>
      <button
        type="button"
        className={['chatbot-fab', fabDragging && 'chatbot-fab--dragging', open && 'chatbot-fab--open']
          .filter(Boolean)
          .join(' ')}
        style={{ left: fabPos.x, top: fabPos.y, width: FAB_SIZE, height: FAB_SIZE }}
        onPointerDown={handleFabPointerDown}
        onPointerMove={handleFabPointerMove}
        onPointerUp={handleFabPointerUp}
        onPointerCancel={handleFabPointerUp}
        aria-label={open ? 'Funga mazungumzo' : 'Fungua mazungumzo'}
        aria-expanded={open}
      >
        <i className={`fas ${open ? 'fa-chevron-down' : 'fa-comments'}`} aria-hidden="true" />
      </button>

      {open && (
        <>
          <div className="chatbot-scrim" onClick={() => setOpen(false)} aria-hidden="true" />
          <aside
            ref={panelRef}
            className={['chatbot-panel', 'chatbot-panel-open', panelDragging && 'chatbot-panel--dragging']
              .filter(Boolean)
              .join(' ')}
            style={{ left: panelPos.left, top: panelPos.top, width: PANEL_W }}
            aria-label="Mazungumzo"
            role="dialog"
          >
            <div className="chatbot-panel-inner">
              <header
                className="chatbot-header chatbot-header-drag"
                onPointerDown={handlePanelHeaderDown}
                aria-label="Buruta dirisha"
              >
                <div className="chatbot-title">
                  <span className="chatbot-title-icon">
                    <i className="fas fa-graduation-cap" aria-hidden="true" />
                  </span>
                  <span className="chatbot-title-text">
                    <span>ARUCASE</span>
                    <span className="chatbot-title-sub">Msaidizi wa Shule / SW-EN</span>
                  </span>
                </div>
                <button
                  type="button"
                  className="chatbot-close"
                  onClick={() => setOpen(false)}
                  aria-label="Funga"
                >
                  <i className="fas fa-times" aria-hidden="true" />
                </button>
              </header>

              <div className="chatbot-messages" role="log" aria-live="polite" aria-relevant="additions text">
                {messages.map((m) => (
                  <div key={m.id} className={`chatbot-msg chatbot-msg-${m.role}`}>
                    {m.role === 'bot' && (
                      <i className="fas fa-leaf chatbot-msg-icon" aria-hidden="true" />
                    )}
                    <div className="chatbot-msg-bubble">
                      <p className="chatbot-msg-text">{renderMessageContent(m.text)}</p>
                      {m.role === 'bot' && (
                        <div className="chatbot-msg-actions">
                          <button
                            type="button"
                            className="chatbot-msg-action"
                            onClick={() => handleCopyMessage(m)}
                            aria-label="Nakili jibu / Copy reply"
                            title="Nakili / Copy"
                          >
                            <i
                              className={`fas ${
                                messageAction?.id === m.id && messageAction.type === 'copy'
                                  ? 'fa-check'
                                  : 'fa-copy'
                              }`}
                              aria-hidden="true"
                            />
                            <span>
                              {messageAction?.id === m.id && messageAction.type === 'copy'
                                ? 'Imenakiliwa'
                                : 'Nakili'}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="chatbot-msg-action"
                            onClick={() => handleShareMessage(m)}
                            aria-label="Shiriki jibu / Share reply"
                            title="Shiriki / Share"
                          >
                            <i
                              className={`fas ${
                                messageAction?.id === m.id &&
                                (messageAction.type === 'share' || messageAction.type === 'share-copy')
                                  ? 'fa-check'
                                  : 'fa-share-nodes'
                              }`}
                              aria-hidden="true"
                            />
                            <span>
                              {messageAction?.id === m.id && messageAction.type === 'share'
                                ? 'Imeshirikiwa'
                                : messageAction?.id === m.id && messageAction.type === 'share-copy'
                                  ? 'Imenakiliwa'
                                  : 'Shiriki'}
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                {loading && (
                  <div className="chatbot-msg chatbot-msg-bot">
                    <i className="fas fa-leaf chatbot-msg-icon" aria-hidden="true" />
                    <div className="chatbot-msg-bubble chatbot-msg-typing">
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              <form className="chatbot-form" onSubmit={handleSend}>
                <input
                  ref={inputRef}
                  type="text"
                  className="chatbot-input"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="Andika swali lako... / Type your question..."
                  autoComplete="off"
                  maxLength={500}
                  disabled={loading}
                  aria-label="Swali lako / Your question"
                />
                <button type="submit" className="chatbot-send" disabled={loading || !input.trim()}>
                  <i className="fas fa-paper-plane" aria-hidden="true" />
                </button>
              </form>
            </div>
          </aside>
        </>
      )}
    </div>
  );

  if (typeof document === 'undefined') return widget;
  return createPortal(widget, document.body);
}
