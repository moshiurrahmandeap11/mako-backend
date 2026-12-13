import { useEffect, useRef, useState } from "preact/hooks";
import { ChatSource, ProductCard, WidgetAPI, WidgetConfig } from "./api";
import { initAutoAddWatcher, requestAddToCart } from "./cartBridge";

interface ChatWidgetProps {
  api: WidgetAPI;
  apiKey: string;
}

interface MessageItem {
  id: string;
  sender: "user" | "bot";
  text: string;
  products?: ProductCard[];
  sources?: ChatSource[];
  thoughts?: string[];
  thinkingSeconds?: number;
  time: string;
  shouldAnimate?: boolean;
  isStreaming?: boolean;
}

// Crisp Vector SVGs (No Emojis)
const BotMascotSvg = () => (
  <svg
    width="32"
    height="32"
    viewBox="0 0 32 32"
    fill="none"
    style={{ flexShrink: 0 }}
  >
    <rect width="32" height="32" rx="8" fill="#E8F8F0" />
    <path d="M16 5V8" stroke="#1DBF73" strokeWidth="2" strokeLinecap="round" />
    <circle cx="16" cy="4" r="1.5" fill="#1DBF73" />
    <rect x="7" y="8" width="18" height="15" rx="4" fill="#0f172a" />
    <circle cx="12" cy="15" r="2" fill="#1DBF73" />
    <circle cx="20" cy="15" r="2" fill="#1DBF73" />
    <path
      d="M13.5 19C14.2 19.8 15 20.2 16 20.2C17 20.2 17.8 19.8 18.5 19"
      stroke="#ffffff"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
    <path
      d="M5 14C5 13 5.8 12.2 6.8 12.2V17.8C5.8 17.8 5 17 5 16V14Z"
      fill="#0f172a"
    />
    <path
      d="M27 14C27 13 26.2 12.2 25.2 12.2V17.8C26.2 17.8 27 17 27 16V14Z"
      fill="#0f172a"
    />
  </svg>
);

const BrainSvg = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04z" />
    <path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04z" />
  </svg>
);

const CloseSvg = () => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const RefreshSvg = () => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="23 4 23 10 17 10" />
    <polyline points="1 20 1 14 7 14" />
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
  </svg>
);

const SendSvg = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="22" y1="2" x2="11" y2="13" />
    <polygon
      points="22 2 15 22 11 13 2 9 22 2"
      fill="currentColor"
      fillOpacity="0.25"
    />
  </svg>
);

const ChevronDownSvg = () => (
  <svg
    width="22"
    height="22"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

const MessageSquareSvg = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ flexShrink: 0, opacity: 0.85 }}
  >
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

function parseSafeOptions(
  rawOptions: any,
): Array<{ name: string; values: string[] }> {
  if (!rawOptions) return [];
  let parsed = rawOptions;
  if (typeof rawOptions === "string") {
    try {
      parsed = JSON.parse(rawOptions);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) {
    if (typeof parsed === "object" && parsed !== null) {
      return Object.entries(parsed).map(([key, val]) => ({
        name: String(key),
        values: Array.isArray(val) ? val.map(String) : [String(val)],
      }));
    }
    return [];
  }
  return parsed
    .filter((opt) => Boolean(opt && typeof opt === "object"))
    .map((opt) => {
      let vals: string[] = [];
      if (Array.isArray(opt.values)) {
        vals = opt.values.map(String);
      } else if (opt.value) {
        vals = [String(opt.value)];
      }
      return {
        name: String(opt.name || "Option"),
        values: vals.filter(Boolean),
      };
    })
    .filter((opt) => opt.values.length > 0);
}

function renderMarkdownText(text: string) {
  if (!text) return null;

  let clean = text
    .replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/g, "")
    .replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, "")
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, "$1")
    .replace(
      /\*\*\s*\[([^\]]+)\]\s*\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tel:[^\s)]+|\/[^\s)]*)\)\s*\*\*/g,
      "[$1]($2)",
    )
    .replace(
      /\[\*\*([^*]+)\*\*\]\s*\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tel:[^\s)]+|\/[^\s)]*)\)/g,
      "[$1]($2)",
    )
    .replace(
      /\[([^\]]+)\]\s*\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tel:[^\s)]+|\/[^\s)]*)\)/g,
      "[$1]($2)",
    )
    .replace(/^#+\s*/gm, "")
    .replace(/#+\s*/g, "")
    .replace(/^[\t ]*\*[\t ]+/gm, "• ")
    .replace(/\n[\t ]*\*[\t ]+/g, "\n• ")
    .replace(/(\d+)\.\s+/g, "\n$1. ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!clean) return null;

  const parts = [];
  const regex =
    /`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tel:[^\s)]+|\/[^\s)]*)\)|\*\*([^*]+)\*\*|(https?:\/\/[^\s<>)"]+)/g;
  let lastIndex = 0;
  let match;

  while ((match = regex.exec(clean)) !== null) {
    if (match.index > lastIndex) {
      parts.push(clean.substring(lastIndex, match.index));
    }

    if (match[1]) {
      parts.push(
        <code
          style={{
            backgroundColor: "#f1f5f9",
            color: "#0f172a",
            padding: "2px 6px",
            borderRadius: "4px",
            fontSize: "12px",
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
            wordBreak: "break-all",
          }}
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] && match[3]) {
      let linkTitle = match[2].replace(/^\*+|\*+$/g, "").trim();
      const linkUrl = match[3];
      const isDirectAction =
        linkUrl.startsWith("mailto:") ||
        linkUrl.startsWith("tel:") ||
        linkTitle.includes("@");

      // Only clean raw 24-character hexadecimal MongoDB/Prisma object IDs
      if (!isDirectAction && /^[a-f0-9]{24}$/i.test(linkTitle)) {
        try {
          const u = new URL(linkUrl);
          if (
            u.pathname &&
            (u.pathname.includes("/products/") ||
              u.pathname.includes("/product/"))
          ) {
            linkTitle = "View Product";
          } else if (
            u.pathname &&
            (u.pathname.includes("/collection") ||
              u.pathname.includes("/category"))
          ) {
            linkTitle = "View Collection";
          } else {
            linkTitle = "View Item";
          }
        } catch {
          linkTitle = "View Item";
        }
      }

      parts.push(
        <a
          href={linkUrl}
          target={isDirectAction ? "_self" : "_blank"}
          rel="noopener noreferrer"
          style={{
            color: "#0284c7",
            backgroundColor: "#f0f9ff",
            border: "1px solid #bae6fd",
            padding: "2px 9px",
            borderRadius: "6px",
            textDecoration: "none",
            fontWeight: "600",
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            margin: "2px 0",
            lineHeight: "1.4",
            transition: "all 0.15s ease",
          }}
        >
          {linkTitle} <span style={{ fontSize: "11px", opacity: 0.8 }}>↗</span>
        </a>,
      );
    } else if (match[4]) {
      parts.push(
        <strong style={{ fontWeight: "700", color: "#0f172a" }}>
          {match[4]}
        </strong>,
      );
    } else if (match[5]) {
      const rawUrl = match[5];
      let displayLabel = rawUrl;
      const isRawEmail = rawUrl.startsWith("mailto:") || rawUrl.includes("@");
      if (!isRawEmail) {
        try {
          const u = new URL(rawUrl);
          if (u.pathname && u.pathname.length > 1) {
            const lastSegment =
              u.pathname.split("/").filter(Boolean).pop() || "";
            displayLabel = lastSegment
              .replace(/[-_]/g, " ")
              .replace(/\b\w/g, (c) => c.toUpperCase());
          } else {
            displayLabel = u.hostname.replace(/^www\./, "");
          }
        } catch {}
      }

      parts.push(
        <a
          href={rawUrl}
          target={isRawEmail ? "_self" : "_blank"}
          rel="noopener noreferrer"
          style={{
            color: "#0284c7",
            backgroundColor: "#f0f9ff",
            border: "1px solid #bae6fd",
            padding: "2px 9px",
            borderRadius: "6px",
            textDecoration: "none",
            fontWeight: "600",
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            margin: "2px 0",
            lineHeight: "1.4",
            wordBreak: "break-all",
          }}
        >
          {displayLabel}{" "}
          <span style={{ fontSize: "11px", opacity: 0.8 }}>↗</span>
        </a>,
      );
    }

    lastIndex = regex.lastIndex;
  }

  if (lastIndex < clean.length) {
    parts.push(clean.substring(lastIndex));
  }

  return parts;
}

function TypewriterMessageText({
  text,
  isBot,
  shouldAnimate = false,
  onType,
}: {
  text: string;
  isBot: boolean;
  shouldAnimate?: boolean;
  onType?: () => void;
}) {
  const [displayedText, setDisplayedText] = useState(
    !isBot || !shouldAnimate ? text : "",
  );

  useEffect(() => {
    if (!isBot || !shouldAnimate) {
      setDisplayedText(text);
      onType?.();
      return;
    }

    const fullText = text || "";
    const charStep = fullText.length > 200 ? 5 : fullText.length > 100 ? 3 : 2;
    let currentPos = 0;
    setDisplayedText("");

    const timer = setInterval(() => {
      currentPos += charStep;
      if (currentPos < fullText.length) {
        setDisplayedText(fullText.slice(0, currentPos));
        onType?.();
      } else {
        setDisplayedText(fullText);
        onType?.();
        clearInterval(timer);
      }
    }, 12);

    return () => clearInterval(timer);
  }, [text, isBot, shouldAnimate]);

  return <span>{renderMarkdownText(displayedText)}</span>;
}

export function ChatWidget({ api }: ChatWidgetProps) {
  const [isOpen, setIsOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return (
        sessionStorage.getItem("labto_widget_open") === "true" ||
        Boolean(sessionStorage.getItem("labto_auto_add"))
      );
    } catch {
      return false;
    }
  });
  const [isClosing, setIsClosing] = useState(false);
  const [isOpeningSkeleton, setIsOpeningSkeleton] = useState(false);
  const [isMobile, setIsMobile] = useState<boolean>(
    typeof window !== "undefined" ? window.innerWidth <= 640 : false,
  );
  const [config, setConfig] = useState<WidgetConfig>({
    primaryColor: "#1DBF73",
    greetingMessage: "Hi there! How can I help today?",
    botName: "AI Assistant",
    position: "bottom-right",
    addToCartEnabled: true,
    hideBranding: false,
    eventBridgeEnabled: false,
    launcherPromptText: "Ask with AI",
    showLauncherPrompt: true,
  });
  const [launcherPromptDismissed, setLauncherPromptDismissed] = useState<boolean>(
    () => {
      if (typeof window === "undefined") return false;
      try {
        return (
          localStorage.getItem(
            `labto_launcher_prompt_dismissed_${api.getApiKey()}`,
          ) === "true"
        );
      } catch {
        return false;
      }
    },
  );
  const dismissLauncherPrompt = () => {
    setLauncherPromptDismissed(true);
    try {
      localStorage.setItem(
        `labto_launcher_prompt_dismissed_${api.getApiKey()}`,
        "true",
      );
    } catch {}
  };
  const isLeft = config.position === "bottom-left";
  const canAddToCart = Boolean(
    config.addToCartEnabled || config.eventBridgeEnabled,
  );
  const [avatarError, setAvatarError] = useState(false);
  const [sessionId, setSessionId] = useState<string>("");
  const sessionPromiseRef = useRef<Promise<string> | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [inputValue, setInputValue] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  // Variant Options Selection Modal state
  const [modalProduct, setModalProduct] = useState<ProductCard | null>(null);
  const [selectedOptionsState, setSelectedOptionsState] = useState<
    Record<string, string>
  >({});
  const [modalQuantity, setModalQuantity] = useState<number>(1);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3000);
  };
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = (smooth = true) => {
    if (messagesContainerRef.current) {
      messagesContainerRef.current.scrollTo({
        top: messagesContainerRef.current.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
    }
    messagesEndRef.current?.scrollIntoView({
      behavior: smooth ? "smooth" : "auto",
    });
  };

  const [windowOffset, setWindowOffset] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [launcherOffset, setLauncherOffset] = useState<{
    x: number;
    y: number;
  }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragStartRef = useRef<{
    clientX: number;
    clientY: number;
    startX: number;
    startY: number;
    target: "window" | "launcher";
  } | null>(null);
  const didDragRef = useRef<boolean>(false);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const [viewportTop, setViewportTop] = useState<number>(0);

  // Mobile VisualViewport listener for Virtual Keyboard handling
  useEffect(() => {
    if (typeof window === "undefined") return;

    const updateViewport = () => {
      const mobile = window.innerWidth <= 640;
      setIsMobile(mobile);
      if (mobile && window.visualViewport) {
        setViewportHeight(window.visualViewport.height);
        setViewportTop(window.visualViewport.offsetTop || 0);
      } else {
        setViewportHeight(null);
        setViewportTop(0);
      }
    };

    updateViewport();

    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", updateViewport);
      window.visualViewport.addEventListener("scroll", updateViewport);
    }
    window.addEventListener("resize", updateViewport);

    return () => {
      if (window.visualViewport) {
        window.visualViewport.removeEventListener("resize", updateViewport);
        window.visualViewport.removeEventListener("scroll", updateViewport);
      }
      window.removeEventListener("resize", updateViewport);
    };
  }, [isOpen]);

  // Lock background body scroll on mobile when widget is open
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (isOpen && isMobile) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [isOpen, isMobile]);

  const handleOpen = () => {
    dismissLauncherPrompt();
    try {
      sessionStorage.setItem("labto_widget_open", "true");
    } catch {}
    setIsClosing(false);
    setIsOpen(true);
    setIsOpeningSkeleton(true);
    setTimeout(() => {
      setIsOpeningSkeleton(false);
      scrollToBottom(false);
    }, 150);
  };

  const handleClose = () => {
    try {
      sessionStorage.removeItem("labto_widget_open");
    } catch {}
    setIsClosing(true);
    setTimeout(() => {
      setIsOpen(false);
      setIsClosing(false);
    }, 220);
  };

  // Dragging event listeners
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!dragStartRef.current) return;
      const dx = e.clientX - dragStartRef.current.clientX;
      const dy = e.clientY - dragStartRef.current.clientY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        didDragRef.current = true;
      }
      if (dragStartRef.current.target === "window") {
        setWindowOffset({
          x: dragStartRef.current.startX + dx,
          y: dragStartRef.current.startY + dy,
        });
      } else {
        setLauncherOffset({
          x: dragStartRef.current.startX + dx,
          y: dragStartRef.current.startY + dy,
        });
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!dragStartRef.current || !e.touches[0]) return;
      const dx = e.touches[0].clientX - dragStartRef.current.clientX;
      const dy = e.touches[0].clientY - dragStartRef.current.clientY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        didDragRef.current = true;
      }
      if (dragStartRef.current.target === "window") {
        setWindowOffset({
          x: dragStartRef.current.startX + dx,
          y: dragStartRef.current.startY + dy,
        });
      } else {
        setLauncherOffset({
          x: dragStartRef.current.startX + dx,
          y: dragStartRef.current.startY + dy,
        });
      }
    };

    const calculateSnap = (
      target: "window" | "launcher",
      currentX: number,
      currentY: number,
    ) => {
      if (typeof window === "undefined") return { x: currentX, y: currentY };
      const windowWidth = window.innerWidth;
      const windowHeight = window.innerHeight;

      const elemWidth =
        target === "window" ? (windowWidth <= 640 ? windowWidth : 390) : 60;
      const elemHeight =
        target === "window" ? (windowHeight <= 640 ? windowHeight : 580) : 60;

      const baseLeft = isLeft ? 24 : windowWidth - 24 - elemWidth;
      const baseTop =
        target === "window"
          ? windowHeight - 96 - elemHeight
          : windowHeight - 24 - elemHeight;

      const absLeft = baseLeft + currentX;
      const absTop = baseTop + currentY;

      // Nearest corner calculation
      const snapLeft =
        absLeft < (windowWidth - elemWidth) / 2
          ? 24
          : windowWidth - 24 - elemWidth;
      const snapTop =
        absTop < (windowHeight - elemHeight) / 2
          ? 24
          : windowHeight - (target === "window" ? 96 : 24) - elemHeight;

      return {
        x: snapLeft - baseLeft,
        y: snapTop - baseTop,
      };
    };

    const onEnd = () => {
      if (dragStartRef.current && didDragRef.current) {
        const target = dragStartRef.current.target;
        if (target === "window") {
          setWindowOffset((prev) => calculateSnap("window", prev.x, prev.y));
        } else {
          setLauncherOffset((prev) =>
            calculateSnap("launcher", prev.x, prev.y),
          );
        }
      }
      dragStartRef.current = null;
      setIsDragging(false);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onEnd);
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onEnd);

    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onEnd);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onEnd);
    };
  }, [isLeft]);

  useEffect(() => {
    // 1. Fetch Config
    api
      .getConfig()
      .then((cfg) => {
        setAvatarError(false);
        setConfig(cfg);
      })
      .catch(console.error);

    // 2. Manage Session
    let storedSession = "";
    try {
      storedSession =
        localStorage.getItem("aiw_session_id") ||
        sessionStorage.getItem("aiw_session_id") ||
        "";
    } catch {}

    const initHistory = (sessId: string) => {
      api
        .getHistory(sessId)
        .then((data) => {
          if (data.messages && data.messages.length > 0) {
            setMessages(data.messages);
          }
        })
        .catch(console.error);
    };

    if (storedSession) {
      setSessionId(storedSession);
      initHistory(storedSession);
    } else {
      const pending = api.createSession().then((newSess) => {
        setSessionId(newSess);
        try {
          localStorage.setItem("aiw_session_id", newSess);
        } catch {}
        return newSess;
      });
      sessionPromiseRef.current = pending;
      pending.catch(console.error);
    }

    // 3. Visitor Tracking
    let vid = "";
    try {
      vid = localStorage.getItem("aiw_visitor_id") || "";
      if (!vid) {
        vid = `vid_${Math.random().toString(36).substring(2, 11)}_${Date.now()}`;
        localStorage.setItem("aiw_visitor_id", vid);
      }
    } catch {
      vid = `vid_${Math.random().toString(36).substring(2, 11)}`;
    }

    api.pingVisitor(vid).catch(console.error);

    // 4. Auto-Add Watcher & Toast Listener
    initAutoAddWatcher();
    const handleToastEvent = (e: any) => {
      if (e.detail?.message) showToast(e.detail.message);
    };
    window.addEventListener("labto:toast", handleToastEvent);
    return () => window.removeEventListener("labto:toast", handleToastEvent);
  }, []);

  useEffect(() => {
    if (isOpen) {
      scrollToBottom(false);
      const timer1 = setTimeout(() => scrollToBottom(false), 50);
      const timer2 = setTimeout(() => scrollToBottom(false), 200);
      return () => {
        clearTimeout(timer1);
        clearTimeout(timer2);
      };
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      scrollToBottom(true);
    }
  }, [messages.length, isLoading, isOpeningSkeleton]);

  const handleSend = async (queryText?: string) => {
    const text = (typeof queryText === "string" ? queryText : inputValue)
      .trim()
      .slice(0, 1200);
    if (!text || isLoading) return;

    const userMsg: MessageItem = {
      id: `user_${Date.now()}`,
      sender: "user",
      text,
      time: "Just now",
    };

    const botMsgId = `bot_${Date.now()}`;
    const startTime = Date.now();
    let calculatedThinkingSeconds = 1;

    const botMsg: MessageItem = {
      id: botMsgId,
      sender: "bot",
      text: "",
      thoughts: [],
      thinkingSeconds: 1,
      time: "Just now",
      isStreaming: true,
    };

    setMessages((prev) => [...prev, userMsg, botMsg]);
    setInputValue("");
    setIsLoading(true);

    let tokenBuffer = "";
    let streamTimer: any = null;
    let hasReceivedFirstToken = false;

    const startBufferDrain = () => {
      if (!streamTimer) {
        streamTimer = setInterval(() => {
          if (tokenBuffer.length > 0) {
            const step = Math.max(
              1,
              Math.min(tokenBuffer.length, Math.ceil(tokenBuffer.length / 2)),
            );
            const chunk = tokenBuffer.slice(0, step);
            tokenBuffer = tokenBuffer.slice(step);

            setMessages((prev) =>
              prev.map((m) =>
                m.id === botMsgId ? { ...m, text: (m.text || "") + chunk } : m,
              ),
            );
            scrollToBottom(false);
          }
        }, 16);
      }
    };

    const onThought = (thought: string) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId
            ? { ...m, thoughts: [...(m.thoughts || []), thought] }
            : m,
        ),
      );
      scrollToBottom(true);
    };

    const onToken = (token: string) => {
      if (!hasReceivedFirstToken) {
        hasReceivedFirstToken = true;
        setIsLoading(false);
        calculatedThinkingSeconds = Math.max(
          1,
          Math.round((Date.now() - startTime) / 1000),
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? { ...m, thinkingSeconds: calculatedThinkingSeconds }
              : m,
          ),
        );
      }
      tokenBuffer += token;
      startBufferDrain();
    };

    const onSources = (sources: ChatSource[]) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === botMsgId ? { ...m, sources } : m)),
      );
    };

    const onDone = (res: any) => {
      if (streamTimer) {
        clearInterval(streamTimer);
        streamTimer = null;
      }
      setIsLoading(false);
      calculatedThinkingSeconds = Math.max(
        1,
        Math.round((Date.now() - startTime) / 1000),
      );

      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId
            ? {
                ...m,
                text: res.reply || m.text,
                products: res.products,
                sources:
                  res.sources && res.sources.length > 0
                    ? res.sources
                    : m.sources,
                thoughts:
                  res.thoughts && res.thoughts.length > 0
                    ? res.thoughts
                    : m.thoughts,
                thinkingSeconds: calculatedThinkingSeconds,
                isStreaming: false,
              }
            : m,
        ),
      );

      // Handle Cart Action & Variant Modal
      if (res.cartAction && canAddToCart) {
        const actionProdId = res.cartAction.productId;
        const targetProd = (res.products || []).find(
          (p: any) =>
            p.id === actionProdId ||
            (p as any).externalId === actionProdId ||
            p.productUrl?.includes(actionProdId),
        ) || {
          id: actionProdId,
          externalId: res.cartAction.productId,
          title: res.cartAction.title || "Product",
          price: res.cartAction.price || 0,
          currency: res.cartAction.currency || "USD",
          productUrl: res.cartAction.productUrl || "#",
          imageUrl: res.cartAction.imageUrl,
          inStock: true,
          options: res.cartAction.options,
          variants: res.cartAction.variants,
        };

        const rawOptions = res.cartAction.options || targetProd.options || [];
        const safeOptions = parseSafeOptions(rawOptions);
        const hasOptions = safeOptions.length > 0;
        const selectedOptsKeys =
          res.cartAction.selectedOptions &&
          typeof res.cartAction.selectedOptions === "object"
            ? Object.keys(res.cartAction.selectedOptions)
            : [];
        const hasAllSelectedOpts =
          hasOptions && selectedOptsKeys.length >= safeOptions.length;

        if (
          res.cartAction.requiresSelection ||
          (hasOptions && !hasAllSelectedOpts && !res.cartAction.variantId)
        ) {
          const defaultOpts: Record<string, string> = {
            ...(res.cartAction.selectedOptions || {}),
          };
          safeOptions.forEach((opt) => {
            if (!defaultOpts[opt.name] && opt.values.length > 0) {
              defaultOpts[opt.name] = opt.values[0];
            }
          });
          setSelectedOptionsState(defaultOpts);
          setModalQuantity(res.cartAction.quantity || 1);
          setModalProduct({
            ...targetProd,
            options: safeOptions,
            productUrl: res.cartAction.productUrl || targetProd.productUrl,
          });
        } else {
          requestAddToCart(
            res.cartAction.productId,
            res.cartAction.quantity || 1,
            res.cartAction.variantId,
            res.cartAction.selectedOptions,
            res.cartAction.productUrl || targetProd.productUrl,
          ).then((result) => {
            if (result.message && result.platform !== "dom_simulation") {
              showToast(result.message);
            }
          });
        }
      }
      scrollToBottom(true);
    };

    const onError = (err: any) => {
      if (streamTimer) {
        clearInterval(streamTimer);
        streamTimer = null;
      }
      setIsLoading(false);
      let errorMsg = "Sorry, I ran into an error. Please try again.";
      if (
        err?.message?.includes("revoked") ||
        err?.message?.includes("Invalid") ||
        err?.message?.includes("Unauthorized")
      ) {
        errorMsg =
          "This assistant is currently offline. Please contact the website administrator.";
      } else if (
        err?.message?.includes("limit") ||
        err?.message?.includes("quota") ||
        err?.message?.includes("429")
      ) {
        errorMsg =
          "Our live chat support is currently taking a short break. Please feel free to reach out to us directly via our Contact page or email!";
      } else if (err?.message) {
        errorMsg = err.message;
      }

      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId
            ? {
                ...m,
                text: errorMsg,
                isStreaming: false,
              }
            : m,
        ),
      );
      scrollToBottom(true);
    };

    let activeSessionId = sessionId;
    if (!activeSessionId) {
      try {
        activeSessionId = sessionPromiseRef.current
          ? await sessionPromiseRef.current
          : await api.createSession();
        setSessionId(activeSessionId);
        try {
          localStorage.setItem("aiw_session_id", activeSessionId);
        } catch {}
      } catch (err) {
        onError(err);
        return;
      }
    }

    await api.streamMessage(
      activeSessionId,
      text,
      onThought,
      onToken,
      onDone,
      onError,
      undefined,
      undefined,
      undefined,
      onSources,
    );
  };

  const handleResetSession = () => {
    api
      .createSession()
      .then((newSess) => {
        setSessionId(newSess);
        try {
          localStorage.setItem("aiw_session_id", newSess);
        } catch {}
        setMessages([
          {
            id: `msg_welcome_${Date.now()}`,
            sender: "bot",
            text: config.greetingMessage || "Hi there! How can I help today?",
            time: "Just now",
          },
        ]);
      })
      .catch(console.error);
  };

  const primaryColor = config.primaryColor || "#0f172a";

  return (
    <div
      style={{
        position: "fixed",
        bottom: "24px",
        right: isLeft ? "auto" : "24px",
        left: isLeft ? "24px" : "auto",
        zIndex: 999999,
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
        userSelect: isDragging ? "none" : "auto",
      }}
    >
      <style>{`
        @keyframes mbot-open-smooth {
          0% {
            opacity: 0;
            transform: scale(0.88) translateY(24px);
          }
          100% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
        @keyframes mbot-close-smooth {
          0% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
          100% {
            opacity: 0;
            transform: scale(0.88) translateY(24px);
          }
        }
        .mbot-window-enter {
          animation: mbot-open-smooth 0.32s cubic-bezier(0.16, 1, 0.3, 1) forwards;
          transform-origin: ${isLeft ? "bottom left" : "bottom right"};
        }
        .mbot-window-exit {
          animation: mbot-close-smooth 0.22s cubic-bezier(0.16, 1, 0.3, 1) forwards;
          transform-origin: ${isLeft ? "bottom left" : "bottom right"};
        }
        @keyframes mbot-shimmer {
          0% { background-position: -200% 0; }
          100% { background-position: 200% 0; }
        }
        @keyframes mbot-spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        @keyframes mbot-prompt-float {
          0%, 100% { transform: translateY(0px); }
          50% { transform: translateY(-4px); }
        }
        @keyframes mbot-user-send {
          0% {
            opacity: 0;
            transform: scale(0.92) translateY(14px);
          }
          65% {
            opacity: 0.95;
            transform: scale(1.01) translateY(-2px);
          }
          100% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
        .mbot-msg-user {
          animation: mbot-user-send 0.28s cubic-bezier(0.16, 1, 0.3, 1) forwards;
          transform-origin: bottom right;
        }
        @keyframes mbot-backdrop-enter {
          0% {
            opacity: 0;
          }
          100% {
            opacity: 1;
          }
        }
        @keyframes mbot-modal-enter {
          0% {
            opacity: 0;
            transform: scale(0.86) translateY(24px);
          }
          100% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
        .mbot-backdrop-anim {
          animation: mbot-backdrop-enter 0.26s cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        .mbot-modal-anim {
          animation: mbot-modal-enter 0.32s cubic-bezier(0.16, 1, 0.3, 1) forwards;
          transform-origin: center bottom;
        }
        .mbot-skeleton {
          background: linear-gradient(90deg, #f1f5f9 25%, #e2e8f0 50%, #f1f5f9 75%);
          background-size: 200% 100%;
          animation: mbot-shimmer 1.4s infinite linear;
          border-radius: 12px;
        }
      `}</style>

      {/* Heavy, Ultra-Premium Enterprise Chat Window Above Launcher FAB */}
      {isOpen && (
        <div
          className={
            !isDragging
              ? isClosing
                ? "mbot-window-exit"
                : "mbot-window-enter"
              : ""
          }
          style={{
            position: isMobile ? "fixed" : "absolute",
            top: isMobile
              ? viewportTop > 0
                ? `${viewportTop}px`
                : "0px"
              : "auto",
            left: isMobile ? "0" : isLeft ? "0" : "auto",
            right: isMobile ? "0" : isLeft ? "auto" : "0",
            bottom: isMobile ? "auto" : "72px",
            zIndex: 999999,
            width: isMobile ? "100vw" : "390px",
            maxWidth: isMobile ? "100vw" : "calc(100vw - 32px)",
            height: isMobile
              ? viewportHeight
                ? `${viewportHeight}px`
                : "100dvh"
              : "580px",
            maxHeight: isMobile
              ? viewportHeight
                ? `${viewportHeight}px`
                : "100dvh"
              : "calc(100vh - 120px)",
            backgroundColor: "#ffffff",
            borderRadius: isMobile ? "0px" : "8px",
            boxShadow:
              "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            border: isMobile ? "none" : "1px solid #E4E5E7",
            transform: isMobile
              ? "none"
              : windowOffset.x !== 0 || windowOffset.y !== 0
                ? `translate3d(${windowOffset.x}px, ${windowOffset.y}px, 0)`
                : "none",
            transition: isMobile
              ? "none"
              : isDragging
                ? "none"
                : "transform 0.35s cubic-bezier(0.25, 1, 0.5, 1)",
          }}
          onWheel={(e) => e.stopPropagation()}
          onTouchMove={(e) => e.stopPropagation()}
        >
          {/* Header (Clean, Heavy, Enterprise-Grade Header) */}
          <div
            onMouseDown={(e: MouseEvent) => {
              if ((e.target as HTMLElement)?.closest("button")) return;
              if (isMobile) return;
              dragStartRef.current = {
                clientX: e.clientX,
                clientY: e.clientY,
                startX: windowOffset.x,
                startY: windowOffset.y,
                target: "window",
              };
              didDragRef.current = false;
              setIsDragging(true);
            }}
            onTouchStart={(e: TouchEvent) => {
              if ((e.target as HTMLElement)?.closest("button")) return;
              if (isMobile || !e.touches[0]) return;
              dragStartRef.current = {
                clientX: e.touches[0].clientX,
                clientY: e.touches[0].clientY,
                startX: windowOffset.x,
                startY: windowOffset.y,
                target: "window",
              };
              didDragRef.current = false;
              setIsDragging(true);
            }}
            style={{
              backgroundColor: config.headerBgColor || "#ffffff",
              padding: "16px 12px 16px 18px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              cursor: isMobile ? "default" : isDragging ? "grabbing" : "grab",
              userSelect: "none",
              borderBottom: "1.5px solid #f1f5f9",
            }}
            title="Click and drag to move chat window"
          >
            {/* Left: Mascot & Titles */}
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              {config.botAvatarUrl && !avatarError ? (
                <img
                  src={config.botAvatarUrl}
                  alt={config.botName || "Bot Avatar"}
                  onError={() => setAvatarError(true)}
                  style={{
                    width: "36px",
                    height: "36px",
                    borderRadius: "8px",
                    objectFit: "cover",
                    border: "1px solid rgba(0, 0, 0, 0.08)",
                    flexShrink: 0,
                  }}
                />
              ) : (
                <BotMascotSvg />
              )}

              <div>
                <h3
                  style={{
                    margin: 0,
                    fontSize: "15px",
                    fontWeight: "700",
                    color: config.headerTextColor || "#0f172a",
                    letterSpacing: "-0.2px",
                  }}
                >
                  {config.botName || "AI Assistant"}
                </h3>
                <span
                  style={{
                    fontSize: "12px",
                    color: config.headerTextColor
                      ? `${config.headerTextColor}CC`
                      : "#64748b",
                    display: "block",
                    marginTop: "1px",
                  }}
                >
                  The team can also help
                </span>
              </div>
            </div>

            {/* Right: Actions (Refresh & Close SVGs) */}
            <div style={{ display: "flex", alignItems: "center", gap: "2px" }}>
              <button
                onClick={handleResetSession}
                title="Restart chat"
                style={{
                  background: "transparent",
                  border: "none",
                  borderRadius: "6px",
                  width: "30px",
                  height: "30px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#64748b",
                  cursor: "pointer",
                  transition: "all 0.15s ease",
                  padding: 0,
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLElement).style.color = "#0f172a";
                  (e.currentTarget as HTMLElement).style.backgroundColor =
                    "#f1f5f9";
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLElement).style.color = "#64748b";
                  (e.currentTarget as HTMLElement).style.backgroundColor =
                    "transparent";
                }}
              >
                <RefreshSvg />
              </button>

              <button
                onClick={handleClose}
                title="Close chat"
                style={{
                  background: "transparent",
                  border: "none",
                  borderRadius: "6px",
                  width: "30px",
                  height: "30px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#64748b",
                  cursor: "pointer",
                  transition: "all 0.15s ease",
                  padding: 0,
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLElement).style.color = "#0f172a";
                  (e.currentTarget as HTMLElement).style.backgroundColor =
                    "#f1f5f9";
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLElement).style.color = "#64748b";
                  (e.currentTarget as HTMLElement).style.backgroundColor =
                    "transparent";
                }}
              >
                <CloseSvg />
              </button>
            </div>
          </div>

          {/* Skeleton Shimmer Loading State (~380ms) */}
          {isOpeningSkeleton ? (
            <div
              style={{
                flex: "1 1 0%",
                padding: "24px 20px",
                display: "flex",
                flexDirection: "column",
                gap: "20px",
              }}
            >
              <div style={{ display: "flex", gap: "12px" }}>
                <div
                  className="mbot-skeleton"
                  style={{
                    width: "40px",
                    height: "40px",
                    borderRadius: "12px",
                    flexShrink: 0,
                  }}
                />
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div
                    className="mbot-skeleton"
                    style={{
                      width: "75%",
                      height: "44px",
                      borderRadius: "16px",
                    }}
                  />
                  <div
                    className="mbot-skeleton"
                    style={{ width: "40%", height: "14px" }}
                  />
                </div>
              </div>

              <div style={{ display: "flex", gap: "12px", marginTop: "14px" }}>
                <div
                  className="mbot-skeleton"
                  style={{
                    width: "40px",
                    height: "40px",
                    borderRadius: "12px",
                    flexShrink: 0,
                  }}
                />
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div
                    className="mbot-skeleton"
                    style={{
                      width: "60%",
                      height: "36px",
                      borderRadius: "16px",
                    }}
                  />
                </div>
              </div>
            </div>
          ) : (
            /* Messages Body */
            <div
              ref={messagesContainerRef}
              onWheel={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              style={{
                flex: "1 1 0%",
                minHeight: 0,
                maxHeight: "100%",
                padding: "20px 18px",
                overflowY: "auto",
                WebkitOverflowScrolling: "touch",
                overscrollBehavior: "contain",
                overscrollBehaviorY: "contain",
                touchAction: "pan-y",
                backgroundColor: "#ffffff",
                display: "flex",
                flexDirection: "column",
                gap: "16px",
              }}
            >
              {/* Message Feed */}
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems:
                      msg.sender === "user" ? "flex-end" : "flex-start",
                  }}
                >
                  {/* AI Reasoning / Live Thinking State (While reasoning) */}
                  {msg.sender === "bot" && msg.isStreaming && !msg.text && (
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "12px",
                        fontWeight: "400",
                        color: "#64748b",
                        backgroundColor: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "14px",
                        padding: "6px 12px",
                        marginBottom: "6px",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "11px",
                          height: "11px",
                          borderRadius: "50%",
                          border: "2px solid #cbd5e1",
                          borderTopColor: primaryColor,
                          animation: "mbot-spin 0.75s linear infinite",
                        }}
                      />
                      <span>Thinking...</span>
                    </div>
                  )}

                  {/* AI Reasoning Collapsed Pill (When thought completed) */}
                  {msg.sender === "bot" &&
                    msg.thoughts &&
                    msg.thoughts.length > 0 &&
                    (msg.text || !msg.isStreaming) && (
                      <details
                        style={{
                          marginBottom: "8px",
                          fontSize: "11.5px",
                          color: "#64748b",
                          backgroundColor: "#f8fafc",
                          border: "1px solid #e2e8f0",
                          borderRadius: "12px",
                          padding: "5px 11px",
                          maxWidth: "92%",
                          lineHeight: "1.4",
                        }}
                      >
                        <summary
                          style={{
                            cursor: "pointer",
                            fontWeight: "500",
                            outline: "none",
                            display: "flex",
                            alignItems: "center",
                            gap: "5px",
                            userSelect: "none",
                            color: "#475569",
                          }}
                        >
                          <BrainSvg /> Thought for {msg.thinkingSeconds || 1}s
                        </summary>
                        <div
                          style={{
                            marginTop: "6px",
                            display: "flex",
                            flexDirection: "column",
                            gap: "4px",
                            borderTop: "1px solid #e2e8f0",
                            paddingTop: "6px",
                            color: "#64748b",
                          }}
                        >
                          {msg.thoughts.map((t, idx) => (
                            <div
                              key={idx}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: "5px",
                              }}
                            >
                              <span style={{ color: "#94a3b8" }}>•</span>
                              <span>{t}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                  {/* Text Bubble */}
                  {Boolean(msg.text || msg.sender === "user") && (
                    <div
                      className={msg.sender === "user" ? "mbot-msg-user" : ""}
                      style={{
                        backgroundColor:
                          msg.sender === "user" ? primaryColor : "#f1f5f9",
                        color: msg.sender === "user" ? "#ffffff" : "#1e293b",
                        padding: "8px 12px",
                        borderRadius:
                          msg.sender === "user"
                            ? "8px 8px 2px 8px"
                            : "8px 8px 8px 2px",
                        maxWidth: "85%",
                        wordBreak: "break-word",
                        whiteSpace: "pre-wrap",
                        boxShadow: "none",
                        fontSize: "14px",
                        lineHeight: "1.55",
                        fontWeight: "400",
                        fontFamily:
                          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
                        border:
                          msg.sender === "user" ? "none" : "1px solid #e2e8f0",
                      }}
                    >
                      {msg.isStreaming ? (
                        renderMarkdownText(msg.text)
                      ) : (
                        <TypewriterMessageText
                          text={msg.text}
                          isBot={msg.sender === "bot"}
                          shouldAnimate={Boolean(msg.shouldAnimate)}
                          onType={() => scrollToBottom(false)}
                        />
                      )}
                    </div>
                  )}

                  {/* Product Cards */}
                  {msg.products && msg.products.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        gap: "10px",
                        overflowX: "auto",
                        maxWidth: "100%",
                        padding: "6px 2px 4px",
                      }}
                    >
                      {msg.products.map((prod, pIdx) => {
                        const safeHref =
                          prod.productUrl &&
                          (prod.productUrl.startsWith("http://") ||
                            prod.productUrl.startsWith("https://") ||
                            prod.productUrl.startsWith("/"))
                            ? prod.productUrl
                            : undefined;
                        return (
                          <div
                            key={prod.id || pIdx}
                            style={{
                              minWidth: "180px",
                              maxWidth: "196px",
                              flexShrink: 0,
                              backgroundColor: "#ffffff",
                              border: "1px solid #e2e8f0",
                              borderRadius: "10px",
                              overflow: "hidden",
                              display: "flex",
                              flexDirection: "column",
                              justifyContent: "space-between",
                              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                            }}
                          >
                            {prod.imageUrl && (
                              <img
                                src={prod.imageUrl}
                                alt={prod.title}
                                onError={(e) => {
                                  (
                                    e.currentTarget as HTMLImageElement
                                  ).style.display = "none";
                                }}
                                style={{
                                  width: "100%",
                                  height: "110px",
                                  objectFit: "cover",
                                  backgroundColor: "#f8fafc",
                                }}
                              />
                            )}
                            <div
                              style={{
                                padding: "8px 10px",
                                display: "flex",
                                flexDirection: "column",
                                gap: "4px",
                                flex: 1,
                              }}
                            >
                              <div
                                style={{
                                  fontSize: "12.5px",
                                  fontWeight: "600",
                                  color: "#0f172a",
                                  lineHeight: "1.3",
                                  display: "-webkit-box",
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: "vertical",
                                  overflow: "hidden",
                                }}
                              >
                                {prod.title}
                              </div>
                              {Number(prod.price || 0) > 0 && (
                                <div
                                  style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: "6px",
                                  }}
                                >
                                  <span
                                    style={{
                                      fontSize: "12px",
                                      fontWeight: "700",
                                      color: primaryColor,
                                    }}
                                  >
                                    {prod.currency === "USD" || !prod.currency
                                      ? `$${Number(prod.price || 0).toFixed(2)}`
                                      : `${prod.currency} ${Number(prod.price || 0).toFixed(2)}`}
                                  </span>
                                  {prod.inStock === false && (
                                    <span
                                      style={{
                                        fontSize: "10px",
                                        fontWeight: "600",
                                        color: "#dc2626",
                                      }}
                                    >
                                      Out of stock
                                    </span>
                                  )}
                                </div>
                              )}
                              <div
                                style={{
                                  display: "flex",
                                  gap: "6px",
                                  marginTop: "4px",
                                }}
                              >
                                {safeHref && (
                                  <a
                                    href={safeHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    style={{
                                      flex: 1,
                                      textAlign: "center",
                                      padding: "5px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #cbd5e1",
                                      color: "#334155",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      textDecoration: "none",
                                    }}
                                  >
                                    View
                                  </a>
                                )}
                                {canAddToCart &&
                                  prod.inStock !== false &&
                                  Number(prod.price || 0) > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const safeOpts = parseSafeOptions(
                                        prod.options || [],
                                      );
                                      if (safeOpts.length > 0) {
                                        const defaults: Record<string, string> =
                                          {};
                                        safeOpts.forEach((opt) => {
                                          if (opt.values.length > 0) {
                                            defaults[opt.name] = opt.values[0];
                                          }
                                        });
                                        setSelectedOptionsState(defaults);
                                        setModalQuantity(1);
                                        setModalProduct({
                                          ...prod,
                                          options: safeOpts,
                                        });
                                      } else {
                                        requestAddToCart(
                                          (prod as any).externalId || prod.id,
                                          1,
                                          prod.variants?.[0]?.id,
                                          undefined,
                                          prod.productUrl,
                                        ).then((res) => {
                                          if (
                                            res.message &&
                                            res.platform !== "dom_simulation"
                                          ) {
                                            showToast(res.message);
                                          }
                                        });
                                      }
                                    }}
                                    style={{
                                      flex: 1,
                                      padding: "5px 6px",
                                      borderRadius: "6px",
                                      border: "none",
                                      backgroundColor: primaryColor,
                                      color: "#ffffff",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      cursor: "pointer",
                                    }}
                                  >
                                    Add
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Source Citation Pills (Claude / ChatGPT / Gemini style) */}
                  {msg.sender === "bot" &&
                    msg.sources &&
                    msg.sources.length > 0 && (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: "6px",
                          marginTop: "8px",
                          marginBottom: "2px",
                          maxWidth: "92%",
                          flexShrink: 0,
                        }}
                      >
                        <span
                          style={{
                            fontSize: "10.5px",
                            fontWeight: "600",
                            color: "#94a3b8",
                            textTransform: "uppercase",
                            letterSpacing: "0.04em",
                            marginRight: "2px",
                            lineHeight: "1.4",
                          }}
                        >
                          Sources
                        </span>
                        {msg.sources.map((src, sIdx) => {
                          let safeUrl = "";
                          let displayLabel = src.title || "";
                          try {
                            const parsed = new URL(src.url);
                            if (
                              parsed.protocol === "http:" ||
                              parsed.protocol === "https:"
                            ) {
                              safeUrl = parsed.href;
                              if (
                                !displayLabel ||
                                displayLabel === src.url ||
                                /^https?:\/\//i.test(displayLabel)
                              ) {
                                const host = parsed.hostname.replace(/^www\./, "");
                                const pathPart =
                                  parsed.pathname && parsed.pathname !== "/"
                                    ? parsed.pathname.replace(/\/$/, "")
                                    : "";
                                displayLabel = `${host}${pathPart}`;
                              }
                            }
                          } catch {}
                          if (!safeUrl) return null;
                          return (
                            <a
                              key={`${safeUrl}_${sIdx}`}
                              href={safeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={safeUrl}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "5px",
                                padding: "4px 9px",
                                borderRadius: "9999px",
                                backgroundColor: "#f1f5f9",
                                border: "1px solid #e2e8f0",
                                color: "#334155",
                                fontSize: "11px",
                                fontWeight: "500",
                                lineHeight: "1.35",
                                minHeight: "24px",
                                boxSizing: "border-box",
                                textDecoration: "none",
                                maxWidth: "210px",
                                flexShrink: 0,
                              }}
                            >
                              <svg
                                width="11"
                                height="11"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="#64748b"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                style={{ flexShrink: 0 }}
                              >
                                <circle cx="12" cy="12" r="10" />
                                <line x1="2" y1="12" x2="22" y2="12" />
                                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                              </svg>
                              <span
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {displayLabel}
                              </span>
                            </a>
                          );
                        })}
                      </div>
                    )}

                  {/* Timestamp under Bot Bubble */}
                  {msg.sender === "bot" && (
                    <span
                      style={{
                        fontSize: "11px",
                        color: "#94a3b8",
                        marginTop: "5px",
                        paddingLeft: "4px",
                      }}
                    >
                      {msg.time}
                    </span>
                  )}
                  {msg.sender === "user" && (
                    <span
                      style={{
                        fontSize: "11px",
                        color: "#94a3b8",
                        marginTop: "4px",
                        paddingRight: "4px",
                      }}
                    >
                      {msg.time}
                    </span>
                  )}
                </div>
              ))}

              {/* Quick Starter Suggestion Chips (Rendered on initial chat) */}
              {messages.length <= 1 && !isLoading && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                    marginTop: "6px",
                    maxWidth: "100%",
                  }}
                >
                  <span
                    style={{
                      fontSize: "12px",
                      color: "#64748b",
                      fontWeight: "500",
                      paddingLeft: "2px",
                    }}
                  >
                    Suggested questions
                  </span>
                  <div
                    style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}
                  >
                    {(config.suggestionChips &&
                    config.suggestionChips.length > 0
                      ? config.suggestionChips.map((text) => ({
                          label: text,
                          query: text,
                        }))
                      : [
                          {
                            label: "View Projects",
                            query: "Show me your portfolio projects",
                          },
                          {
                            label: "Our Services",
                            query: "What services do you provide?",
                          },
                          {
                            label: "Contact Info",
                            query: "How can I contact you?",
                          },
                        ]
                    ).map((chip, i) => (
                      <button
                        key={i}
                        type="button"
                        onClick={() => handleSend(chip.query)}
                        style={{
                          backgroundColor: "#ffffff",
                          color: "#334155",
                          border: "1px solid #e2e8f0",
                          borderRadius: "8px",
                          padding: "7px 13px",
                          fontSize: "12.5px",
                          fontWeight: "400",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          transition: "all 0.15s ease",
                          boxShadow: "none",
                          userSelect: "none",
                        }}
                        onMouseEnter={(e) => {
                          (
                            e.currentTarget as HTMLElement
                          ).style.backgroundColor = "#f8fafc";
                          (e.currentTarget as HTMLElement).style.borderColor =
                            "#cbd5e1";
                        }}
                        onMouseLeave={(e) => {
                          (
                            e.currentTarget as HTMLElement
                          ).style.backgroundColor = "#ffffff";
                          (e.currentTarget as HTMLElement).style.borderColor =
                            "#e2e8f0";
                        }}
                      >
                        <MessageSquareSvg />
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}

          {/* Heavy Footer Input Bar with SVG Send Button */}
          <div
            style={{
              padding: "14px 18px",
              backgroundColor: "#ffffff",
              borderTop: "1.5px solid #f1f5f9",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSend();
              }}
              style={{
                display: "flex",
                gap: "8px",
                alignItems: "center",
                backgroundColor: "#ffffff",
                border: "1.5px solid #cbd5e1",
                borderRadius: "8px",
                padding: "4px 6px 4px 14px",
                boxShadow: "none",
              }}
            >
              <input
                type="text"
                placeholder="Ask about products, pricing, or anything..."
                value={inputValue}
                maxLength={1200}
                onFocus={() => {
                  if (isMobile) {
                    setTimeout(() => scrollToBottom(false), 220);
                  }
                }}
                onInput={(e: any) =>
                  setInputValue((e.target.value || "").slice(0, 1200))
                }
                style={{
                  flex: 1,
                  padding: "9px 0",
                  border: "none",
                  backgroundColor: "transparent",
                  color: "#0f172a",
                  fontSize: "14px",
                  outline: "none",
                }}
              />
              {inputValue.length >= 1000 && (
                <span
                  style={{
                    fontSize: "10.5px",
                    color: inputValue.length >= 1150 ? "#ef4444" : "#64748b",
                    fontWeight: "600",
                    paddingRight: "4px",
                  }}
                >
                  {inputValue.length}/1200
                </span>
              )}

              <button
                type="submit"
                disabled={!inputValue.trim() || isLoading}
                title="Send message"
                style={{
                  backgroundColor: inputValue.trim()
                    ? primaryColor || "#1DBF73"
                    : "#cbd5e1",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  width: "34px",
                  height: "34px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor:
                    inputValue.trim() && !isLoading ? "pointer" : "default",
                  transition: "all 0.2s ease",
                  flexShrink: 0,
                }}
              >
                <SendSvg />
              </button>
            </form>

            {/* Subtle Clean Watermark */}
            {!config.hideBranding && (
              <div
                style={{
                  textAlign: "center",
                  fontSize: "10.5px",
                  color: "#94a3b8",
                  letterSpacing: "0.2px",
                  marginTop: "2px",
                }}
              >
                Powered by{" "}
                <strong style={{ color: "#64748b", fontWeight: "600" }}>
                  Labto AI
                </strong>
              </div>
            )}
          </div>

          {/* Toast Notification Banner */}
          {toastMsg && (
            <div
              style={{
                position: "absolute",
                top: "64px",
                left: "50%",
                transform: "translateX(-50%)",
                backgroundColor: "#0f172a",
                color: "#ffffff",
                padding: "8px 16px",
                borderRadius: "20px",
                fontSize: "12px",
                fontWeight: "600",
                boxShadow: "0 10px 15px -3px rgba(0,0,0,0.3)",
                zIndex: 99999,
                display: "flex",
                alignItems: "center",
                gap: "6px",
                border: "1px solid rgba(255,255,255,0.1)",
                animation: "fadeIn 0.2s ease",
              }}
            >
              <span>✓</span>
              <span>{toastMsg}</span>
            </div>
          )}

          {/* Product Variant Options Selection Modal */}
          {modalProduct && (
            <div
              className="mbot-backdrop-anim"
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: "rgba(15, 23, 42, 0.65)",
                backdropFilter: "blur(4px)",
                zIndex: 9999,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "16px",
              }}
            >
              <div
                className="mbot-modal-anim"
                style={{
                  backgroundColor: "#ffffff",
                  borderRadius: "16px",
                  padding: "20px",
                  maxWidth: "310px",
                  width: "100%",
                  boxShadow: "0 20px 25px -5px rgba(0,0,0,0.15)",
                  border: "1px solid #e2e8f0",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: "10px",
                  }}
                >
                  <h4
                    style={{
                      margin: 0,
                      fontSize: "14px",
                      fontWeight: "700",
                      color: "#0f172a",
                    }}
                  >
                    Select Product Options
                  </h4>
                  <button
                    type="button"
                    onClick={() => setModalProduct(null)}
                    style={{
                      background: "none",
                      border: "none",
                      cursor: "pointer",
                      color: "#64748b",
                      fontSize: "16px",
                      fontWeight: "700",
                    }}
                  >
                    ✕
                  </button>
                </div>

                <div
                  style={{
                    marginBottom: "14px",
                    fontSize: "12.5px",
                    color: "#334155",
                  }}
                >
                  <div style={{ fontWeight: "600", color: "#0f172a" }}>
                    {modalProduct.title}
                  </div>
                  {modalProduct.price > 0 && (
                    <div
                      style={{
                        fontSize: "13px",
                        fontWeight: "700",
                        color: primaryColor,
                        marginTop: "2px",
                      }}
                    >
                      ${modalProduct.price} {modalProduct.currency || "USD"}
                    </div>
                  )}
                </div>

                {parseSafeOptions(modalProduct.options).map((opt) => (
                  <div key={opt.name} style={{ marginBottom: "12px" }}>
                    <label
                      style={{
                        display: "block",
                        fontSize: "11px",
                        fontWeight: "600",
                        color: "#64748b",
                        textTransform: "uppercase",
                        marginBottom: "6px",
                      }}
                    >
                      {opt.name}:{" "}
                      <span style={{ color: "#0f172a", textTransform: "none" }}>
                        {selectedOptionsState[opt.name] || opt.values[0]}
                      </span>
                    </label>
                    <div
                      style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}
                    >
                      {opt.values.map((val) => {
                        const isSelected =
                          selectedOptionsState[opt.name] === val;
                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() =>
                              setSelectedOptionsState((prev) => ({
                                ...prev,
                                [opt.name]: val,
                              }))
                            }
                            style={{
                              padding: "5px 12px",
                              borderRadius: "8px",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                              border: isSelected
                                ? `2px solid ${primaryColor}`
                                : "1px solid #cbd5e1",
                              backgroundColor: isSelected
                                ? `${primaryColor}15`
                                : "#ffffff",
                              color: isSelected ? primaryColor : "#334155",
                              transition: "all 0.15s ease",
                            }}
                          >
                            {val}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {/* Quantity Selector */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginTop: "16px",
                    marginBottom: "16px",
                  }}
                >
                  <span
                    style={{
                      fontSize: "12px",
                      fontWeight: "600",
                      color: "#64748b",
                    }}
                  >
                    Quantity:
                  </span>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      border: "1px solid #cbd5e1",
                      borderRadius: "8px",
                      overflow: "hidden",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setModalQuantity((q) => Math.max(1, q - 1))
                      }
                      style={{
                        width: "28px",
                        height: "28px",
                        border: "none",
                        backgroundColor: "#f8fafc",
                        cursor: "pointer",
                        fontWeight: "bold",
                      }}
                    >
                      -
                    </button>
                    <span
                      style={{
                        padding: "0 10px",
                        fontSize: "12px",
                        fontWeight: "600",
                      }}
                    >
                      {modalQuantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => setModalQuantity((q) => q + 1)}
                      style={{
                        width: "28px",
                        height: "28px",
                        border: "none",
                        backgroundColor: "#f8fafc",
                        cursor: "pointer",
                        fontWeight: "bold",
                      }}
                    >
                      +
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    const variantsList = Array.isArray(modalProduct.variants)
                      ? modalProduct.variants
                      : [];
                    const selectedVariant = variantsList.find((v: any) => {
                      if (!v.options) return false;
                      return Object.entries(selectedOptionsState).every(
                        ([k, val]) =>
                          String(v.options?.[k]).toLowerCase() ===
                          String(val).toLowerCase(),
                      );
                    });

                    const optSummary = Object.entries(selectedOptionsState)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(", ");

                    const confirmMsg: MessageItem = {
                      id: `bot_confirm_${Date.now()}`,
                      sender: "bot",
                      text: optSummary
                        ? `Added **[${modalProduct.title}](${modalProduct.productUrl || `/products/${modalProduct.id}`})** (${optSummary}, Quantity: ${modalQuantity}) to your cart! 🛍️`
                        : `Added **[${modalProduct.title}](${modalProduct.productUrl || `/products/${modalProduct.id}`})** (Quantity: ${modalQuantity}) to your cart! 🛍️`,
                      products: [modalProduct],
                      time: "Just now",
                    };
                    setMessages((prev) => [...prev, confirmMsg]);
                    setTimeout(() => scrollToBottom(true), 50);

                    if (!canAddToCart) {
                      setModalProduct(null);
                      return;
                    }
                    requestAddToCart(
                      (modalProduct as any).externalId || modalProduct.id,
                      modalQuantity,
                      selectedVariant?.id,
                      selectedOptionsState,
                      modalProduct.productUrl,
                    ).then((res) => {
                      if (res.platform !== "dom_simulation") {
                        showToast(
                          res.message ||
                            `Added '${modalProduct.title}' to cart!`,
                        );
                      }
                    });
                    setModalProduct(null);
                  }}
                  style={{
                    width: "100%",
                    padding: "10px",
                    backgroundColor: primaryColor,
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "10px",
                    fontWeight: "700",
                    fontSize: "13px",
                    cursor: "pointer",
                    boxShadow: "0 4px 12px rgba(29, 191, 115, 0.25)",
                  }}
                >
                  Confirm & Add to Cart
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* First-Visit Floating Launcher Prompt ("Ask with AI") */}
      {!isOpen &&
        !launcherPromptDismissed &&
        config.showLauncherPrompt !== false &&
        Boolean((config.launcherPromptText ?? "Ask with AI").trim()) && (
          <button
            type="button"
            onClick={handleOpen}
            aria-label={config.launcherPromptText || "Ask with AI"}
            style={{
              position: "absolute",
              bottom: "10px",
              right: isLeft ? "auto" : "72px",
              left: isLeft ? "72px" : "auto",
              backgroundColor: "#ffffff",
              color: "#0f172a",
              border: "1px solid rgba(15, 23, 42, 0.1)",
              borderRadius: "9999px",
              padding: "9px 14px",
              fontSize: "13px",
              fontWeight: "600",
              lineHeight: "1.2",
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
              boxShadow:
                "0 10px 25px -5px rgba(15, 23, 42, 0.14), 0 4px 10px -4px rgba(15, 23, 42, 0.08)",
              cursor: "pointer",
              animation: "mbot-prompt-float 2.6s ease-in-out infinite",
              transform:
                launcherOffset.x !== 0 || launcherOffset.y !== 0
                  ? `translate3d(${launcherOffset.x}px, ${launcherOffset.y}px, 0)`
                  : undefined,
            }}
          >
            <span
              style={{
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                backgroundColor:
                  config.launcherBgColor || primaryColor || "#1DBF73",
                boxShadow: `0 0 8px ${config.launcherBgColor || primaryColor || "#1DBF73"}`,
                flexShrink: 0,
              }}
            />
            <span>{(config.launcherPromptText ?? "Ask with AI").trim()}</span>
          </button>
        )}

      {/* Floating Circular Launcher FAB (Always visible, morphs to Down Arrow when open) */}
      <button
        onMouseDown={(e: MouseEvent) => {
          dragStartRef.current = {
            clientX: e.clientX,
            clientY: e.clientY,
            startX: launcherOffset.x,
            startY: launcherOffset.y,
            target: "launcher",
          };
          didDragRef.current = false;
          setIsDragging(true);
        }}
        onTouchStart={(e: TouchEvent) => {
          if (!e.touches[0]) return;
          dragStartRef.current = {
            clientX: e.touches[0].clientX,
            clientY: e.touches[0].clientY,
            startX: launcherOffset.x,
            startY: launcherOffset.y,
            target: "launcher",
          };
          didDragRef.current = false;
          setIsDragging(true);
        }}
        onClick={() => {
          if (!didDragRef.current) {
            if (isOpen) {
              handleClose();
            } else {
              handleOpen();
            }
          }
        }}
        title={isOpen ? "Close chat" : "Open AI Assistant"}
        style={{
          width: "60px",
          height: "60px",
          borderRadius: "50%",
          backgroundColor: isOpen
            ? "#14844E"
            : config.launcherBgColor || primaryColor || "#1DBF73",
          color: config.launcherIconColor || "#ffffff",
          border: "2px solid rgba(255, 255, 255, 0.25)",
          cursor: isDragging ? "grabbing" : "pointer",
          boxShadow:
            "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
          userSelect: "none",
          transform:
            launcherOffset.x !== 0 || launcherOffset.y !== 0
              ? `translate3d(${launcherOffset.x}px, ${launcherOffset.y}px, 0)`
              : "none",
          transition: isDragging
            ? "none"
            : "transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1), background-color 0.2s ease, box-shadow 0.2s ease",
        }}
      >
        {/* Glowing Active Status Beacon (When closed) */}
        {!isOpen && (
          <div
            style={{
              position: "absolute",
              top: "2px",
              right: "2px",
              width: "14px",
              height: "14px",
              backgroundColor: "#1DBF73",
              borderRadius: "50%",
              border: "2.5px solid #ffffff",
              boxShadow: "0 0 8px rgba(29, 191, 115, 0.85)",
            }}
          />
        )}

        {isOpen ? (
          <ChevronDownSvg />
        ) : (
          <svg
            width="26"
            height="26"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
          </svg>
        )}
      </button>
    </div>
  );
}
