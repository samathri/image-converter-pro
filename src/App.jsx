import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { Icon } from "./icons.jsx";
import Paywall from "./Paywall.jsx";
import BillingModal from "./BillingModal.jsx";
import ReferralModal from "./ReferralModal.jsx";
import AccountMenu from "./AccountMenu.jsx";
import NamesPage from "./NamesPage.jsx";
import CreatePage from "./CreatePage.jsx";
import RemoveBgPage from "./RemoveBgPage.jsx";
import { useSession } from "./useSession.js";
import { usePasteImages } from "./usePasteImages.js";
import PasteLink from "./PasteLink.jsx";
import { pickImages } from "./pickImages.js";
import { downloadFile, fetchJson, formatDate, uploadFile } from "./api.js";
import "./Account.css";

const FORMATS = [
  { id: "AVIF", note: "Smallest files" },
  { id: "WEBP", note: "Best all-rounder" },
  { id: "JPEG", note: "Universal photos" },
  { id: "JPG", note: "JPEG, .jpg name" },
  { id: "PNG", note: "Palette, lossless-ish" },
];

const PRESETS = [
  { size: 50, unit: "KB" },
  { size: 100, unit: "KB" },
  { size: 250, unit: "KB" },
  { size: 500, unit: "KB" },
  { size: 1, unit: "MB" },
  { size: 2, unit: "MB" },
];

// Big Pro batches are converted in parts of about this many output files, so
// each request finishes well within the server's time limit.
const PART_OUTPUTS = 8;

const ACCEPT = ".jpg,.jpeg,.png,.webp,.avif";

// The app has two pages: the converter (/) and Names & alt text (/names).
const PAGES = { convert: "/", names: "/names", create: "/create", removebg: "/remove-background" };

const pageFromPath = () => {
  const path = window.location.pathname.replace(/\/+$/, "");

  if (path === "" || path === "/index.html") return "convert";
  // Sign-in links (Google, email) come back on their own paths; show the app there.
  if (/callback|verify/i.test(path)) return "convert";

  return Object.keys(PAGES).find((id) => PAGES[id] === path) || "notfound";
};

// What to do once someone finishes signing in (kept across Google's redirect).
const AUTH_INTENT = "icp-auth-intent";

function readIntent() {
  try {
    const intent = sessionStorage.getItem(AUTH_INTENT);

    sessionStorage.removeItem(AUTH_INTENT);
    return intent;
  } catch {
    return null;
  }
}

// A brand-new account (created in the last 10 minutes), seen for the first time in this browser.
function isFirstVisit(user) {
  if (!user?.createdAt || Date.now() - new Date(user.createdAt) > 10 * 60 * 1000) return false;

  try {
    const key = `icp-welcomed-${user.id}`;

    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "1");
  } catch {
    // storage unavailable: treat as new
  }

  return true;
}

let nextId = 0;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function isValidUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

// Topbar meter: each free conversion is a "roll of film".
// Whole days left until a date (at least 1 while it hasn't passed).
function daysLeft(iso) {
  return Math.max(1, Math.ceil((new Date(iso) - Date.now()) / 864e5));
}

// "Your Pro plan ends in N days" / "Your Pro plan ended" banner.
function ExpiryBanner({ account, onRenew }) {
  const key = account?.proUntil || account?.proEndedAt;
  const [hidden, setHidden] = useState(() => {
    try {
      return sessionStorage.getItem("icp-expiry-dismissed") === key;
    } catch {
      return false;
    }
  });

  if (!account?.user || account.admin || hidden) return null;

  let text;

  if (account.plan === "pro" && account.proUntil && daysLeft(account.proUntil) <= 7) {
    const left = daysLeft(account.proUntil);

    text = `Your Pro plan ends in ${left} day${left === 1 ? "" : "s"} (${formatDate(account.proUntil, { day: "numeric", month: "short" })}).`;
  } else if (account.plan !== "pro" && account.proEndedAt) {
    text = `Your Pro plan ended on ${formatDate(account.proEndedAt, { day: "numeric", month: "short" })}.`;
  } else {
    return null;
  }

  const dismiss = () => {
    setHidden(true);

    try {
      sessionStorage.setItem("icp-expiry-dismissed", key);
    } catch {
      // storage unavailable: it just shows again next time
    }
  };

  return (
    <div className="expiry-banner" role="status">
      {Icon.clock}
      <span>{text}</span>
      <button type="button" className="expiry-renew" onClick={onRenew}>Renew Pro</button>
      <button type="button" className="expiry-close" onClick={dismiss} aria-label="Dismiss">{Icon.x}</button>
    </div>
  );
}

function RollMeter({ account, onUpgrade }) {
  if (!account) return null;

  if (account.admin) {
    return (
      <div className="roll-meter is-pro" title="Admins have unlimited access">
        <span className="pro-chip">{Icon.shield} Admin</span>
        <span className="roll-label">Unlimited access</span>
      </div>
    );
  }

  if (account.plan === "pro") {
    const renews = formatDate(account.proUntil, {
      day: "numeric",
      month: "short",
    });
    const left = daysLeft(account.proUntil);
    const ending = left <= 7;

    return (
      <button
        className={`roll-meter is-pro ${ending ? "is-expiring" : ""}`}
        onClick={onUpgrade}
        title={`Pro until ${renews}`}
      >
        <span className="pro-chip">{Icon.sparkle} Pro</span>
        <span className="roll-label">
          {ending ? `Ends in ${left} day${left === 1 ? "" : "s"}` : `Unlimited film · until ${renews}`}
        </span>
      </button>
    );
  }

  if (account.latestPayment?.status === "pending") {
    return (
      <button className="roll-meter is-pending" onClick={onUpgrade}>
        <span className="pending-dot" aria-hidden="true" />
        <span className="roll-label">Pro under review</span>
        <span className="roll-cta">{Icon.clock}</span>
      </button>
    );
  }

  const empty = account.usesLeft === 0;

  return (
    <button
      className={`roll-meter ${empty ? "is-empty" : ""}`}
      onClick={onUpgrade}
      title="Free rolls left. Each roll develops up to 5 images."
    >
      <span className="rolls" aria-hidden="true">
        {Array.from({ length: account.freeUses }).map((_, i) => (
          <i
            key={i}
            className={i < account.usesLeft ? "is-full" : ""}
          />
        ))}
      </span>
      <span className="roll-label">
        {empty
          ? "Out of free film"
          : `${account.usesLeft} free roll${account.usesLeft === 1 ? "" : "s"} left`}
      </span>
      <span className="roll-cta">Go Pro</span>
    </button>
  );
}


export default function App() {
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem("icp-theme") || "dark";
    } catch {
      return "dark";
    }
  });
  const [files, setFiles] = useState([]);
  const [imageUrls, setImageUrls] = useState("");
  const [selectedFormats, setSelectedFormats] =
    useState(["WEBP"]);
  const [targetSize, setTargetSize] = useState(500);
  const [sizeUnit, setSizeUnit] = useState("KB");
  const [dragging, setDragging] = useState(false);
  // idle | uploading | converting
  const [phase, setPhase] = useState("idle");
  const [progress, setProgress] = useState(0);
  // { done, total } images while a big batch is converted in parts
  const [developed, setDeveloped] = useState(null);
  const [notice, setNotice] = useState(null);
  const [account, setAccount] = useState(null);
  // null | "exhausted" | "too-many" | "upgrade"
  const [paywall, setPaywall] = useState(null);
  const [page, setPage] = useState(pageFromPath);
  // Names & alt text page state lives here so it survives switching pages.
  const [namesItems, setNamesItems] = useState([]);
  const [namesFields, setNamesFields] = useState(["name", "alt"]);
  const [bgItems, setBgItems] = useState([]);
  // Create images page state, kept the same way.
  const [createItems, setCreateItems] = useState([]);
  const [createSettings, setCreateSettings] = useState({
    prompt: "",
    style: "photo",
    shape: "square",
    count: 1,
    enhance: false,
  });
  const { authLoaded, userId, clerk } = useSession();
  const [billingOpen, setBillingOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const previousPlan = useRef(null);
  // Read once: the URL is cleaned right after, but effects may re-run.
  const [paymentResult] = useState(() =>
    new URLSearchParams(window.location.search).get("payment")
  );
  // PayPal adds ?token=ORDER_ID when it sends the buyer back.
  const [paymentToken] = useState(() =>
    new URLSearchParams(window.location.search).get("token")
  );
  const paypalHandled = useRef(false);
  const fileInput = useRef(null);
  const noticeRef = useRef(null);
  const filesRef = useRef(files);

  filesRef.current = files;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;

    try {
      localStorage.setItem("icp-theme", theme);
    } catch {
      // storage unavailable, theme just won't persist
    }
  }, [theme]);


  // Retries a few times, so a slow start (or a blip) doesn't leave the page without an account.
  const refreshAccount = useCallback(async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const data = await fetchJson("/api/me");

        setAccount(data);
        return data;
      } catch {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }

    return null;
  }, []);

  // Load the account once Clerk knows who's signed in, and again when that changes.
  useEffect(() => {
    if (authLoaded) refreshAccount();
  }, [authLoaded, userId, refreshAccount]);

  const pendingReview = account?.latestPayment?.status === "pending";

  // While a payment is under review, check back so Pro unlocks
  // without a page reload once the admin approves it.
  useEffect(() => {
    if (!pendingReview) return;

    const interval = setInterval(refreshAccount, 20000);
    const onFocus = () => refreshAccount();

    window.addEventListener("focus", onFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [pendingReview, refreshAccount]);

  // Reminder emails link to /?renew=1: open billing (or sign-in first).
  // ?renew=1 comes from reminder emails, ?upgrade=1 from Google sign-up.
  const [renewRequested] = useState(() => {
    const params = new URLSearchParams(window.location.search);

    return params.has("renew") || params.has("upgrade");
  });

  useEffect(() => {
    if (!renewRequested || !account) return;

    history.replaceState(null, "", window.location.pathname);

    if (account.user && !account.admin) setBillingOpen(true);
    else if (!account.user) openAuth("signIn", "upgrade");
  }, [renewRequested, account?.user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Coming back from PayPal: capture the payment (once) and show the result.
  useEffect(() => {
    if (!paymentResult?.startsWith("paypal") || paypalHandled.current) return;

    paypalHandled.current = true;
    history.replaceState(null, "", window.location.pathname);

    if (paymentResult === "paypal-cancel") {
      fetchJson("/api/billing/paypal/cancel", { method: "POST", json: { orderId: paymentToken } }).catch(() => {});
      setNotice({
        type: "warn",
        title: "Payment cancelled",
        text: "No money was taken. You can try again any time.",
      });
      return;
    }

    setNotice({
      type: "warn",
      title: "Confirming your payment…",
      text: "Finishing your PayPal payment. This takes a few seconds.",
    });

    fetchJson("/api/billing/paypal/capture", { method: "POST", json: { orderId: paymentToken } })
      .then(async () => {
        const data = await refreshAccount();

        previousPlan.current = `${data?.user?.id ?? "anon"}:pro`;
        setNotice({
          type: "success",
          title: "Your Pro pass is ready!",
          text: `Payment confirmed. Unlimited film until ${formatDate(data?.proUntil)}.`,
        });
      })
      .catch((error) => {
        setNotice({ type: "error", title: "Payment not completed", text: error.message });
      });
  }, [paymentResult, paymentToken, refreshAccount]);

  // Coming back from PayHere: ?payment=return or ?payment=cancelled.
  useEffect(() => {
    const result = paymentResult;

    if (!result || result.startsWith("paypal")) return;

    history.replaceState(null, "", window.location.pathname);

    if (result === "cancelled") {
      setNotice({
        type: "warn",
        title: "Payment cancelled",
        text: "No money was taken. You can try again any time.",
      });
      return;
    }

    setNotice({
      type: "warn",
      title: "Confirming your payment…",
      text: "PayHere is confirming your payment. Pro will unlock here in a moment.",
    });

    // PayHere confirms to our server separately, so check until Pro shows up.
    let tries = 0;
    let stopped = false;

    const check = async () => {
      const data = await refreshAccount();

      if (stopped) return;

      if (data?.plan === "pro") {
        previousPlan.current = `${data.user?.id ?? "anon"}:pro`;
        setNotice({
          type: "success",
          title: "Your Pro pass is ready!",
          text: `Payment confirmed. Unlimited film until ${formatDate(data.proUntil)}.`,
        });
        return;
      }

      if (++tries < 40) {
        setTimeout(check, 3000);
      } else {
        setNotice({
          type: "warn",
          title: "Still waiting for PayHere",
          text: "Your payment hasn't been confirmed yet. If money was taken, Pro will unlock shortly. Contact us if it doesn't.",
        });
      }
    };

    check();

    return () => {
      stopped = true;
    };
  }, [paymentResult, refreshAccount]);

  // Celebrate when the same user's plan flips from free to Pro (a real
  // upgrade), not when someone signs in to an account that already has Pro.
  useEffect(() => {
    if (!account) return;

    const key = `${account.user?.id ?? "anon"}:${account.plan}`;
    const [prevUser, prevPlan] = (previousPlan.current || "").split(":");

    if (
      prevPlan === "free" &&
      account.plan === "pro" &&
      prevUser === String(account.user?.id ?? "anon") &&
      !account.admin
    ) {
      setNotice({
        type: "success",
        title: "Your Pro pass is ready!",
        text: `Your payment was confirmed. Unlimited film until ${formatDate(account.proUntil)}.`,
      });
    }

    previousPlan.current = key;
  }, [account]);

  // Release thumbnail URLs when the app unmounts.
  useEffect(
    () => () =>
      filesRef.current.forEach((f) =>
        URL.revokeObjectURL(f.preview)
      ),
    []
  );

  // On phones the message (and its Download button) can land below the screen
  // or behind the bottom tab bar, so bring it into view.
  useEffect(() => {
    if (notice) noticeRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [notice]);

  const urlLines = imageUrls
    .split("\n")
    .map((u) => u.trim())
    .filter(Boolean);
  const validUrls = urlLines.filter(isValidUrl);
  const invalidCount = urlLines.length - validUrls.length;

  const sourceCount = files.length + validUrls.length;
  const outputCount = sourceCount * selectedFormats.length;
  const totalBytes = files.reduce((sum, f) => sum + f.file.size, 0);
  const busy = phase !== "idle";

  const isFree = account?.plan === "free";
  const freeLimit = account?.maxImages ?? Infinity;
  const outOfFilm = isFree && account.usesLeft === 0;
  const overLimit = isFree && sourceCount > freeLimit;
  const overProLimit = Boolean(account) && !isFree && sourceCount > freeLimit;

  const goTo = (next) => {
    if (next === page) return;

    history.pushState(null, "", PAGES[next]);
    setPage(next);
    window.scrollTo(0, 0);
  };

  useEffect(() => {
    const onPop = () => setPage(pageFromPath());

    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // From the Names page: the renamed images (with alt text) go to the converter.
  // Images that came from the converter replace their originals there.
  const sendToConverter = (renamed, title = "New names are in") => {
    setFiles((current) => {
      const next = [...current];

      for (const { file, alt, sourceId } of renamed) {
        const index = next.findIndex((f) => f.id === sourceId);
        const image = { file, alt, preview: URL.createObjectURL(file) };

        if (index >= 0) {
          URL.revokeObjectURL(next[index].preview);
          next[index] = { ...next[index], ...image };
        } else {
          next.push({ id: nextId++, ...image });
        }
      }

      return next;
    });

    goTo("convert");
    setNotice({
      type: "success",
      title,
      text: `${renamed.length} image${renamed.length === 1 ? "" : "s"} ready. Pick a format and size, then develop.`,
    });
  };

  // From the converter: write names and alt text for the loaded images first.
  const sendToNames = () => {
    setNamesItems((current) => [
      ...current,
      ...files
        .filter((f) => !current.some((item) => item.sourceId === f.id))
        .map((f) => ({ id: `c${f.id}`, sourceId: f.id, file: f.file, preview: URL.createObjectURL(f.file) })),
    ]);
    goTo("names");
  };

  // From the Create page: new images go to the Names page.
  const createdToNames = (newFiles) => {
    setNamesItems((current) => [
      ...current,
      ...newFiles.map((file) => ({ id: `g${nextId++}`, file, preview: URL.createObjectURL(file) })),
    ]);
    goTo("names");
  };

  const addFiles = (fileList) => {
    const picked = pickImages(fileList);
    const images = picked.images.map((file) => ({
      id: nextId++,
      file,
      preview: URL.createObjectURL(file),
    }));

    if (images.length > 0) {
      setFiles((current) => [...current, ...images]);
      setNotice(null);
    }

    if (picked.message) {
      setNotice({
        type: "warn",
        title: images.length > 0 ? "Some files weren't added" : "Nothing was added",
        text: picked.message,
      });
    }
  };

  // Ctrl+V on the converter page adds pasted images.
  usePasteImages(addFiles, page === "convert");

  const pasteMessage = (text) => setNotice({ type: "warn", title: "Nothing to paste", text });

  const removeFile = (id) => {
    const target = files.find((f) => f.id === id);

    if (target) URL.revokeObjectURL(target.preview);
    setFiles(files.filter((f) => f.id !== id));
  };

  const clearFiles = () => {
    files.forEach((f) => URL.revokeObjectURL(f.preview));
    setFiles([]);
  };

  const toggleFormat = (format) => {
    setSelectedFormats((current) =>
      current.includes(format)
        ? current.filter((f) => f !== format)
        : [...current, format]
    );
  };

  // Stable references so modal Escape listeners aren't re-added each render.
  const closePaywall = useCallback(() => setPaywall(null), []);
  const closeBilling = useCallback(() => setBillingOpen(false), []);
  const closeInvite = useCallback(() => setInviteOpen(false), []);

  // Invite links (?ref=CODE): remember the inviter for when this visitor signs up.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("ref");

    if (!code) return;

    params.delete("ref");
    history.replaceState(null, "", window.location.pathname + (params.size ? `?${params}` : ""));
    fetchJson("/api/promo/referral/visit", { method: "POST", json: { code } }).catch(() => {});
  }, []);

  // Opens Clerk's sign-in or sign-up window. "upgrade" = open billing afterwards.
  const openAuth = (mode, intent = mode) => {
    setPaywall(null);

    try {
      sessionStorage.setItem(AUTH_INTENT, intent);
    } catch {
      // storage unavailable: billing just won't open by itself
    }

    if (mode === "signUp") clerk.openSignUp();
    else clerk.openSignIn();
  };

  // Pro needs an account: sign up first, then pay.
  const startUpgrade = () => {
    setPaywall(null);

    if (account?.user) {
      setBillingOpen(true);
    } else {
      openAuth("signUp", "upgrade");
    }
  };

  // After signing in: new accounts, and anyone who came from a Buy Pro
  // button, go straight to the purchase window.
  const signedInUser = account?.user?.id;

  useEffect(() => {
    if (!signedInUser) return;

    const intent = readIntent();
    const firstVisit = isFirstVisit(account.user);

    if (account.plan !== "pro" && !account.admin && (firstVisit || intent === "upgrade")) {
      setBillingOpen(true);
    }
  }, [signedInUser]); // eslint-disable-line react-hooks/exhaustive-deps

  const signOut = async () => {
    previousPlan.current = null;
    setBillingOpen(false);
    await clerk.signOut();
  };

  // Converts a big batch part by part, then joins the results into one zip.
  // A part that fails doesn't lose the others.
  const convertInParts = async (sources, size, options) => {
    const parts = [];
    const failedUrls = [];
    const failedFiles = [];
    let lastError = null;

    for (let start = 0; start < sources.length; start += size) {
      const batch = sources.slice(start, start + size);

      setDeveloped({ done: start, total: sources.length });

      try {
        const result = await fetchJson("/api/convert", {
          method: "POST",
          json: {
            ...options,
            part: true,
            uploads: batch.filter((s) => s.upload).map((s) => s.upload),
            imageUrls: batch.filter((s) => s.url).map((s) => s.url),
          },
        });

        parts.push(result);
        failedUrls.push(...result.failedUrls);
        failedFiles.push(...result.failedFiles);
      } catch (error) {
        lastError = error;

        if (error.data?.failedFiles || error.data?.failedUrls) {
          // Nothing in this part could be converted; the server says why.
          failedFiles.push(...(error.data.failedFiles || []));
          failedUrls.push(...(error.data.failedUrls || []));
        } else {
          const reason = error.status ? error.message : "connection problem, please try again";

          failedFiles.push(...batch.map((s) => ({ name: s.upload?.name || s.url, reason })));
        }
      }
    }

    if (parts.length === 0) throw lastError;

    setDeveloped({ done: sources.length, total: sources.length });

    const failed = { failedUrls, failedFiles };

    try {
      const bundle = await fetchJson("/api/convert/bundle", {
        method: "POST",
        json: { parts: parts.map((p) => p.part) },
      });

      return { ...bundle, ...failed };
    } catch {
      // Too big for one zip (or a network problem): offer the parts instead.
      return {
        ...failed,
        size: parts.reduce((sum, p) => sum + p.size, 0),
        downloads: parts.map((p, i) => ({ url: p.downloadUrl, filename: `converted-images-${i + 1}.zip` })),
      };
    }
  };

  // `limit` lets a free user develop only the first N sources.
  const convertImages = async (limit = Infinity) => {
    const sendFiles = files.slice(0, limit);
    const sendUrls = validUrls.slice(
      0,
      Math.max(0, limit - sendFiles.length)
    );

    if (sourceCount === 0) {
      setNotice({
        type: "error",
        title: "Nothing to develop yet",
        text: "Add some images or paste image URLs first.",
      });
      return;
    }

    if (selectedFormats.length === 0) {
      setNotice({
        type: "error",
        title: "Pick a format",
        text: "Select at least one output format.",
      });
      return;
    }

    if (!(Number(targetSize) > 0)) {
      setNotice({
        type: "error",
        title: "Check the target size",
        text: "Target size must be greater than 0.",
      });
      return;
    }

    if (outOfFilm) {
      setPaywall("exhausted");
      return;
    }

    if (isFree && sendFiles.length + sendUrls.length > freeLimit) {
      setPaywall("too-many");
      return;
    }

    if (overProLimit) {
      setNotice({
        type: "error",
        title: `Up to ${freeLimit} images at a time`,
        text: `You've added ${sourceCount}. Remove ${sourceCount - freeLimit}, then develop the rest in a second batch.`,
      });
      return;
    }

    setPaywall(null);

    setNotice(null);
    setProgress(0);
    setPhase("uploading");

    try {
      // 1. Upload the images to storage (straight to Vercel Blob in production).
      const totalBytes = sendFiles.reduce((sum, f) => sum + f.file.size, 0) || 1;
      const loaded = sendFiles.map(() => 0);
      const uploads = [];

      for (const [i, f] of sendFiles.entries()) {
        const pathname = await uploadFile(f.file, {
          account,
          onProgress: (p) => {
            loaded[i] = p * f.file.size;
            setProgress(loaded.reduce((a, b) => a + b, 0) / totalBytes);
          },
        });

        loaded[i] = f.file.size;
        // Alt text from the Names page is saved in the zip as alt-text.csv.
        uploads.push({ pathname, name: f.file.name, alt: f.alt });
      }

      // 2. Convert on the server, which returns a temporary download link.
      setProgress(1);
      setPhase("converting");

      const options = { formats: selectedFormats, targetSize, sizeUnit };
      const sources = [...uploads.map((upload) => ({ upload })), ...sendUrls.map((url) => ({ url }))];
      const partSize = Math.max(1, Math.floor(PART_OUTPUTS / selectedFormats.length));

      // Free batches are small and use one roll per request, so they're never split.
      const result =
        !isFree && sources.length > partSize
          ? await convertInParts(sources, partSize, options)
          : await fetchJson("/api/convert", {
              method: "POST",
              json: { uploads, imageUrls: sendUrls, ...options },
            });

      // Usually one file; several only when a big batch couldn't be joined.
      const downloads = result.downloads || [{ url: result.downloadUrl, filename: result.filename }];
      const failedUrls = result.failedUrls;
      const failedFiles = result.failedFiles || [];
      const updated = await fetchJson("/api/me").catch(() => null);
      let rollsText = "";

      if (updated) {
        setAccount(updated);

        if (updated.plan === "free") {
          rollsText =
            updated.usesLeft === 0
              ? " That was your last free roll."
              : ` ${updated.usesLeft} free roll${updated.usesLeft === 1 ? "" : "s"} left.`;
        }
      }

      setNotice({
        type: failedUrls.length + failedFiles.length > 0 ? "warn" : "success",
        title: "Developed!",
        text:
          downloads.length === 1
            ? `${downloads[0].filename} (${formatBytes(result.size)}) is ready.${rollsText}`
            : `Your images are ready in ${downloads.length} zips (${formatBytes(result.size)}). Download each one.`,
        failedUrls,
        failedFiles,
        // Nothing downloads until the user clicks Download.
        downloads,
      });
    } catch (error) {
      if (error.code === "QUOTA_EXHAUSTED" || error.code === "TOO_MANY_IMAGES") {
        // Merge, so storage details from /api/me are kept.
        if (error.data?.account) setAccount((a) => ({ ...a, ...error.data.account }));
        setPaywall(
          error.code === "QUOTA_EXHAUSTED" ? "exhausted" : "too-many"
        );
        return;
      }

      setNotice({
        type: "error",
        title: "Conversion failed",
        text: error.message,
      });
    } finally {
      setPhase("idle");
      setDeveloped(null);
    }
  };

  const stack = files.slice(-3);

  return (
    <div className="app">
      <div className="grain" aria-hidden="true" />

      {account?.campaign && !account.admin && (
        <div className="sale-banner">
          {Icon.megaphone}
          <span>
            <strong>{account.campaign.banner || account.campaign.name}</strong>
            {" · "}
            {account.campaign.discountPercent}% off Pro
            {account.campaign.endsAt &&
              ` until ${formatDate(account.campaign.endsAt, { day: "numeric", month: "short" })}`}
          </span>
          {account.plan !== "pro" && (
            <button
              type="button"
              onClick={() => (account.user ? setBillingOpen(true) : openAuth("signUp", "upgrade"))}
            >
              Get the deal
            </button>
          )}
        </div>
      )}

      <ExpiryBanner account={account} onRenew={() => setBillingOpen(true)} />

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">{Icon.aperture}</span>
          <div>
            <h1>
              Image Converter <span className="brand-pro">Pro</span>
            </h1>
            <p>Convert · Compress · Download · Optimize</p>
          </div>
        </div>

        <nav className="page-tabs" aria-label="Pages">
          {[
            ["convert", "Converter", Icon.aperture, "Convert"],
            ["names", "Names & alt text", Icon.sparkle, "Names"],
            ["create", "Create images", Icon.image, "Create"],
            ["removebg", "Remove background", Icon.cutout, "Cut out"],
          ].map(([id, label, icon, short]) => (
            <a
              key={id}
              href={PAGES[id]}
              className={page === id ? "is-active" : ""}
              aria-current={page === id ? "page" : undefined}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                goTo(id);
              }}
            >
              {icon}
              <span className="tab-label">{label}</span>
              <span className="tab-short">{short}</span>
              {id !== "convert" && <em className="pro-tag">Pro</em>}
            </a>
          ))}
        </nav>

        <div className="topbar-actions">
          <RollMeter
            account={account}
            onUpgrade={() =>
              account.admin
                ? null
                : account.plan === "pro" || pendingReview
                ? setBillingOpen(true)
                : setPaywall(outOfFilm ? "exhausted" : "upgrade")
            }
          />

          <AccountMenu
            account={account}
            onSignIn={() => openAuth("signIn")}
            onManage={() => clerk.openUserProfile()}
            onBilling={() => setBillingOpen(true)}
            onInvite={() => setInviteOpen(true)}
            onSignOut={signOut}
          />

          <button
            className="icon-btn"
            onClick={() =>
              setTheme(theme === "dark" ? "light" : "dark")
            }
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            title="Toggle theme"
          >
            {theme === "dark" ? Icon.sun : Icon.moon}
          </button>
        </div>
      </header>

      {page === "notfound" ? (
        <main className="not-found">
          <p className="eyebrow">Error 404</p>
          <h2>This page doesn't exist</h2>
          <p>The link may be old or mistyped. Everything lives on the pages above.</p>
          <a
            href="/"
            className="develop-btn not-found-btn"
            onClick={(e) => {
              e.preventDefault();
              goTo("convert");
            }}
          >
            <span className="develop-label">Go to the converter {Icon.arrow}</span>
          </a>
        </main>
      ) : page === "removebg" ? (
        <RemoveBgPage
          items={bgItems}
          setItems={setBgItems}
          account={account}
          onLocked={() => setPaywall("removebg")}
          onSendToConverter={(images) => sendToConverter(images, "Added to the converter")}
        />
      ) : page === "create" ? (
        <CreatePage
          items={createItems}
          setItems={setCreateItems}
          settings={createSettings}
          setSettings={setCreateSettings}
          account={account}
          onLocked={() => setPaywall("create")}
          onSendToConverter={(images) => sendToConverter(images, "Added to the converter")}
          onSendToNames={createdToNames}
        />
      ) : page === "names" ? (
        <NamesPage
          items={namesItems}
          setItems={setNamesItems}
          fields={namesFields}
          setFields={setNamesFields}
          account={account}
          onLocked={() => setPaywall("ai")}
          onSendToConverter={sendToConverter}
        />
      ) : (
      <main className="layout">
        <section className="workspace">
          <div
            className={`dropzone ${dragging ? "is-dragging" : ""} ${files.length ? "has-files" : ""}`}
            onClick={() => fileInput.current.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInput.current.click();
              }
            }}
            role="button"
            tabIndex={0}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(e.dataTransfer.files);
            }}
          >
            <input
              ref={fileInput}
              type="file"
              accept={ACCEPT}
              multiple
              hidden
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = "";
              }}
            />

            <div className="drop-copy">
              <span className="eyebrow">Step 01 · Load the film</span>
              <h2>
                {dragging ? (
                  "Let go to add them"
                ) : files.length ? (
                  "Add more images"
                ) : (
                  <>
                    <span className="hint-mouse">Drop your images here</span>
                    <span className="hint-touch">Add your images</span>
                  </>
                )}
              </h2>
              <p>
                JPG, PNG, WEBP or AVIF. Add as many as you like:{" "}
                <span className="hint-mouse">
                  <u>browse your computer</u>, drop them here, or{" "}
                  <PasteLink onFiles={addFiles} onMessage={pasteMessage} /> (Ctrl+V).
                </span>
                <span className="hint-touch">
                  <u>tap here</u> to choose photos from your device.
                </span>
              </p>
            </div>

            <div className="drop-stack" aria-hidden="true">
              {/* Phones always show the upload icon; larger screens show the photo stack. */}
              <div className={`drop-empty ${stack.length ? "has-stack" : ""}`}>{Icon.upload}</div>
              {stack.map((f, i) => (
                <div
                  key={f.id}
                  className="stack-print"
                  style={{
                    "--r": `${(i - (stack.length - 1) / 2) * 9}deg`,
                    "--x": `${(i - (stack.length - 1) / 2) * 34}px`,
                  }}
                >
                  <img src={f.preview} alt="" />
                </div>
              ))}
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <span className="panel-icon">{Icon.link}</span>
              <div>
                <h3>Pull from the web</h3>
                <p>One image URL per line</p>
              </div>
              {urlLines.length > 0 && (
                <span className="pill">
                  {validUrls.length} link{validUrls.length === 1 ? "" : "s"}
                  {invalidCount > 0 && (
                    <em> · {invalidCount} invalid</em>
                  )}
                </span>
              )}
            </div>

            <textarea
              className="url-box"
              value={imageUrls}
              onChange={(e) => setImageUrls(e.target.value)}
              spellCheck={false}
              placeholder={`https://example.com/image1.jpg
https://example.com/image2.png
https://example.com/image3.webp`}
            />
          </div>

          <div className="panel">
            <div className="panel-head">
              <span className="panel-icon">{Icon.aperture}</span>
              <div>
                <h3>Contact sheet</h3>
                <p>
                  {files.length === 0
                    ? "Your uploaded images appear here"
                    : `${files.length} image${files.length === 1 ? "" : "s"} · ${formatBytes(totalBytes)}`}
                </p>
              </div>
              {files.length > 0 && (
                <>
                  <button className="text-btn name-with-ai" onClick={sendToNames}>
                    {Icon.sparkle} Name with AI
                  </button>
                  <button className="text-btn" onClick={clearFiles}>
                    Clear all
                  </button>
                </>
              )}
            </div>

            {overLimit && (
              <div className="roll-banner">
                <span className="roll-banner-icon">{Icon.film}</span>
                <p>
                  <strong>A free roll holds {freeLimit} exposures.</strong>{" "}
                  You&apos;ve loaded {sourceCount}
                  {validUrls.length > 0 ? " (including URLs)" : ""}, so{" "}
                  {sourceCount - freeLimit} won&apos;t fit.
                </p>
                <button onClick={() => setPaywall("too-many")}>
                  Go Pro
                </button>
              </div>
            )}

            {overProLimit && (
              <div className="roll-banner">
                <span className="roll-banner-icon">{Icon.film}</span>
                <p>
                  <strong>Up to {freeLimit} images at a time.</strong>{" "}
                  You&apos;ve added {sourceCount}
                  {validUrls.length > 0 ? " (including URLs)" : ""}, so remove{" "}
                  {sourceCount - freeLimit} to develop this batch.
                </p>
              </div>
            )}

            {files.length === 0 ? (
              <div className="sheet-empty">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="frame-ghost" />
                ))}
              </div>
            ) : (
              <div className="sheet">
                {files.map((f, i) => (
                  <figure
                    key={f.id}
                    className={`print ${isFree && i >= freeLimit ? "is-locked" : ""}`}
                    style={{ "--tilt": `${((i * 37) % 7) - 3}deg` }}
                  >
                    <div className="print-photo">
                      <img src={f.preview} alt={f.file.name} />
                      {isFree && i >= freeLimit && (
                        <button
                          className="print-lock"
                          onClick={() => setPaywall("too-many")}
                          aria-label="Unlock with Pro"
                        >
                          {Icon.lock}
                          <span>Pro frame</span>
                        </button>
                      )}
                    </div>
                    <figcaption>
                      <span className="print-name" title={f.file.name}>
                        {f.file.name}
                      </span>
                      <span className="print-size">
                        {formatBytes(f.file.size)}
                      </span>
                    </figcaption>
                    <button
                      className="print-remove"
                      onClick={() => removeFile(f.id)}
                      aria-label={`Remove ${f.file.name}`}
                    >
                      {Icon.x}
                    </button>
                  </figure>
                ))}
              </div>
            )}
          </div>

        </section>

        <aside className="recipe">
          <div className="recipe-card">
            <span className="eyebrow">Step 02 · The recipe</span>

            <div className="field">
              <label>Output formats</label>
              <div className="format-grid">
                {FORMATS.map(({ id, note }) => {
                  const active = selectedFormats.includes(id);

                  return (
                    <button
                      key={id}
                      className={`format-tile ${active ? "is-active" : ""}`}
                      onClick={() => toggleFormat(id)}
                      aria-pressed={active}
                    >
                      <span className="format-check">{Icon.check}</span>
                      <strong>.{id.toLowerCase()}</strong>
                      <small>{note}</small>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="field">
              <label htmlFor="target-size">Target size per image</label>
              <div className="size-input">
                <input
                  id="target-size"
                  type="number"
                  min="1"
                  value={targetSize}
                  onChange={(e) => setTargetSize(e.target.value)}
                />
                <div className="segmented" role="group" aria-label="Unit">
                  {["KB", "MB"].map((unit) => (
                    <button
                      key={unit}
                      className={sizeUnit === unit ? "is-active" : ""}
                      onClick={() => setSizeUnit(unit)}
                      aria-pressed={sizeUnit === unit}
                    >
                      {unit}
                    </button>
                  ))}
                </div>
              </div>
              <div className="presets">
                {PRESETS.map(({ size, unit }) => {
                  const active =
                    Number(targetSize) === size && sizeUnit === unit;

                  return (
                    <button
                      key={`${size}${unit}`}
                      className={active ? "is-active" : ""}
                      onClick={() => {
                        setTargetSize(size);
                        setSizeUnit(unit);
                      }}
                    >
                      {size} {unit}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="equation">
              <div>
                <strong>{sourceCount}</strong>
                <span>sources</span>
              </div>
              <i>×</i>
              <div>
                <strong>{selectedFormats.length}</strong>
                <span>formats</span>
              </div>
              <i>=</i>
              <div className="equation-result">
                <strong>{outputCount}</strong>
                <span>files out</span>
              </div>
            </div>

            <button
              className={`develop-btn ${busy ? "is-busy" : ""}`}
              onClick={() => convertImages()}
              disabled={busy}
              style={{ "--p": phase !== "converting" ? progress : developed ? developed.done / developed.total : 1 }}
            >
              <span className="develop-fill" aria-hidden="true" />
              <span className="develop-label">
                {phase === "uploading" &&
                  `Uploading ${Math.round(progress * 100)}%`}
                {phase === "converting" &&
                  (!developed
                    ? "Developing…"
                    : developed.done < developed.total
                      ? `Developed ${developed.done} of ${developed.total}…`
                      : "Packing your zip…")}
                {phase === "idle" && outOfFilm && (
                  <>{Icon.lock} Get more film</>
                )}
                {phase === "idle" && !outOfFilm && (
                  <>
                    {overLimit && Icon.lock}
                    Develop {outputCount > 0 ? outputCount : ""} image
                    {outputCount === 1 ? "" : "s"} {Icon.arrow}
                  </>
                )}
              </span>
            </button>

            <p className="hint">
              {isFree && !outOfFilm
                ? `Uses 1 of your ${account.usesLeft} free roll${account.usesLeft === 1 ? "" : "s"} · up to ${freeLimit} images`
                : outputCount > 1
                  ? "Multiple results download as a single .zip"
                  : "Download your result when it's ready"}
            </p>

            {notice && (
              <div ref={noticeRef} className={`notice notice-${notice.type}`} role="status">
                <span className="notice-icon">
                  {notice.type === "error" ? Icon.alert : Icon.check}
                </span>
                <div>
                  <strong>{notice.title}</strong>
                  <p>{notice.text}</p>
                  {notice.downloads?.map((d) => (
                    <button
                      key={d.url}
                      type="button"
                      className="notice-download"
                      onClick={() => downloadFile(d.url, d.filename)}
                    >
                      {Icon.download} Download {d.filename}
                    </button>
                  ))}
                  {notice.failedFiles?.length > 0 && (
                    <>
                      <p>These images couldn&apos;t be converted:</p>
                      <ul>
                        {notice.failedFiles.map((f, i) => (
                          <li key={i}>{f.name}: {f.reason}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {notice.failedUrls?.length > 0 && (
                    <>
                      <p>These URLs couldn&apos;t be downloaded:</p>
                      <ul>
                        {notice.failedUrls.map((url) => (
                          <li key={url}>{url}</li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
                <button
                  className="notice-close"
                  onClick={() => setNotice(null)}
                  aria-label="Dismiss"
                >
                  {Icon.x}
                </button>
              </div>
            )}
          </div>
        </aside>
      </main>
      )}

      <footer className="footer">
        {page === "removebg"
          ? "Backgrounds are removed in your browser. Your photos are never uploaded."
          : page === "names"
            ? "Only small previews are sent to the AI. Your photos stay on your device."
            : page === "convert"
              ? "Your uploads are deleted right after converting. Results are deleted within about a day."
              : null}
      </footer>

      {paywall && account && (
        <Paywall
          reason={paywall}
          account={account}
          imageCount={sourceCount}
          previews={files.map((f) => f.preview)}
          onClose={closePaywall}
          onUpgrade={startUpgrade}
          onDevelopFirst={() => convertImages(freeLimit)}
        />
      )}

      {inviteOpen && account?.user && <ReferralModal onClose={closeInvite} />}

      {billingOpen && account?.user && (
        <BillingModal
          account={account}
          onClose={closeBilling}
          onSubmitted={refreshAccount}
        />
      )}
    </div>
  );
}
