import { ArrowDown, ArrowRight, Check, ChevronRight, CircleDot, Database, Menu, Pause, Play, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, errorText, type Session } from '../lib/api.ts';
import { Link, navigate } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { cx, useToast } from '../lib/ui.tsx';

export function BrandMark() {
  return <span className="brand"><svg className="brand-symbol" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M5 5h9v9H5zM18 5h9v9h-9zM5 18h9v9H5z" fill="currentColor"/><path d="M18 18h9v9h-9z" stroke="currentColor" strokeWidth="2"/><path d="M22.5 20.5v4M20.5 22.5h4" stroke="currentColor" strokeWidth="1.5"/></svg><span>opsdesk<span className="brand-period">.</span></span></span>;
}

/** Creates a real temporary workspace. The landing visualization never calls this. */
export function useStartDemo() {
  const { apply } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      const s = await api<Session>('/api/auth/demo', { method: 'POST' });
      apply(s);
      navigate('/app/overview');
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not start the demo', description: errorText(e) });
    } finally { setBusy(false); }
  };
  return { start, busy };
}

export function SiteNav() {
  const { session } = useSession();
  const [open, setOpen] = useState(false);
  useEffect(() => { const onEscape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); }; window.addEventListener('keydown', onEscape); return () => window.removeEventListener('keydown', onEscape); }, []);
  return <header className="site-nav"><div className="site-nav-inner">
    <Link to="/" aria-label="OpsDesk home" onClick={() => setOpen(false)}><BrandMark /></Link>
    <nav className={cx('site-links', open && 'is-open')} aria-label="Product navigation">
      <a href="/#product" onClick={() => setOpen(false)}>Product</a><a href="/#workflow" onClick={() => setOpen(false)}>How it works</a><a href="/#controls" onClick={() => setOpen(false)}>Controls</a><a href="/#developers" onClick={() => setOpen(false)}>Developers</a>
    </nav>
    <div className="site-nav-actions">{session ? <Link to="/app/overview" className="landing-button landing-button-primary">Open workspace <ArrowRight size={15}/></Link> : <><Link to="/login" className="site-signin">Sign in</Link><Link to="/register" className="landing-button landing-button-primary">Get started <ArrowRight size={15}/></Link></>}</div>
    <button type="button" className="site-menu" aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <X size={20}/> : <Menu size={20}/>}</button>
  </div></header>;
}

const stages = [
  { title: 'Request received', kicker: 'INBOX', detail: '“The jacket doesn’t fit. Can I get a refund?”', tool: 'customer message' },
  { title: 'Intent identified', kicker: 'AI AGENT', detail: 'Refund request · order NS-1002', tool: 'record_intent' },
  { title: 'Customer & order found', kicker: 'MCP TOOLS', detail: 'Alex Morgan · $149.50 · delivered 9 days ago', tool: 'get_customer → get_order' },
  { title: 'Policy checked', kicker: 'BUSINESS RULES', detail: 'Within 30-day window · eligible for review', tool: 'check_refund_eligibility' },
  { title: 'Approval requested', kicker: 'HUMAN CHECKPOINT', detail: 'Full refund of $149.50 awaits an administrator', tool: 'request_refund' },
  { title: 'Approval granted', kicker: 'HUMAN CHECKPOINT', detail: 'Illustrative administrator approved the exact amount', tool: 'approval decision' },
  { title: 'Refund processed', kicker: 'SIMULATED PAYMENT', detail: '$149.50 recorded with a simulated reference', tool: 'mock payment provider' },
  { title: 'Response recorded', kicker: 'INBOX', detail: 'Customer reply recorded · no email sent', tool: 'send_customer_reply' },
];

function Demo() {
  const [stage, setStage] = useState(0);
  const [playing, setPlaying] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => { if (!playing) return; const timer = window.setInterval(() => setStage(n => (n + 1) % stages.length), 2100); return () => window.clearInterval(timer); }, [playing]);
  const current = stages[stage]!;
  return <div className="demo-shell" aria-label="Illustrative interactive OpsDesk product demonstration">
    <div className="demo-top"><div className="demo-top-left"><span className="demo-window-mark"/><span className="demo-window-mark"/><span className="demo-window-mark"/><span className="demo-path"><BrandMark /><ChevronRight size={13}/> Inbox <ChevronRight size={13}/> NS-1002</span></div><span className="demo-live"><span/> ILLUSTRATIVE DEMO</span></div>
    <div className="demo-body">
      <aside className="demo-rail"><div className="demo-rail-title">WORKSPACE</div><div className="demo-rail-item">▦ <span>Overview</span></div><div className="demo-rail-item selected">▣ <span>Inbox</span><b>1</b></div><div className="demo-rail-item">◇ <span>Approvals</span></div><div className="demo-rail-item">⌘ <span>Agent runs</span></div><div className="demo-rail-bottom"><span className="status-pip"/> Agent active</div></aside>
      <div className="demo-conversation"><div className="demo-panel-heading"><span>CONVERSATION / 001</span><span>OPEN</span></div><div className="demo-customer"><span className="demo-avatar">AM</span><div><strong>Alex Morgan</strong><small>alex@example.com</small></div></div><h3>Refund for my jacket</h3><div className="demo-message">Hi, the jacket from order NS-1002 doesn't fit. Could I get a refund please?<small>Customer · 10:42 AM</small></div><div className="demo-reply" data-visible={stage >= 7}><span className="status-pip"/> Reply recorded in inbox. Email not sent.</div></div>
      <div className="demo-execution"><div className="demo-panel-heading"><span>AGENT EXECUTION</span><span className="demo-running"><span className="status-pip"/> {stage === 4 ? 'AWAITING APPROVAL' : stage === 7 ? 'COMPLETED' : 'IN PROGRESS'}</span></div><div className="demo-execution-title"><div><small>RUN / NS-1002</small><h3>From request to resolution.</h3></div><span className="demo-progress-number">0{stage + 1} <span>/ 08</span></span></div><div className="demo-progress"><span style={{ transform: `scaleX(${(stage + 1) / stages.length})` }}/></div><div className="demo-stage-list">{stages.map((s, i) => <button type="button" key={s.title} className={cx('demo-stage', i === stage && 'current', i < stage && 'done')} onClick={() => { setStage(i); setPlaying(false); }} aria-current={i === stage ? 'step' : undefined}><span className="demo-stage-icon">{i < stage ? <Check size={12}/> : i === stage ? <CircleDot size={13}/> : <span/>}</span><span className="demo-stage-copy"><strong>{s.title}</strong><small>{i === stage ? s.detail : s.tool}</small></span><span className="demo-stage-index">0{i + 1}</span></button>)}</div><div className="demo-controls demo-controls-compact"><button type="button" onClick={() => setPlaying(!playing)} aria-label={playing ? 'Pause demonstration' : 'Play demonstration'}>{playing ? <Pause size={15}/> : <Play size={15}/>}</button><button type="button" onClick={() => { setStage(0); setPlaying(true); }} aria-label="Restart demonstration"><RotateCcw size={15}/></button><span>SELECT A STEP TO EXPLORE</span></div></div>
      <div className="demo-context"><div className="demo-panel-heading">CURRENT SIGNAL</div><span className="demo-context-kicker">{current.kicker}</span><h3>{current.title}<span>.</span></h3><p>{current.detail}</p><div className="demo-code"><span>TOOL / EVENT</span><code>{current.tool}</code></div><div className="demo-approval" data-visible={stage >= 4 && stage <= 5}><ShieldCheck size={19}/><div><strong>{stage === 4 ? 'Human decision needed' : 'Approval granted'}</strong><small>Exact amount · $149.50</small></div></div><div className="demo-controls"><button type="button" onClick={() => setPlaying(!playing)} aria-label={playing ? 'Pause demonstration' : 'Play demonstration'}>{playing ? <Pause size={15}/> : <Play size={15}/>}</button><button type="button" onClick={() => { setStage(0); setPlaying(true); }} aria-label="Restart demonstration"><RotateCcw size={15}/></button><span>SELECT A STEP TO EXPLORE</span></div></div>
    </div><div className="demo-foot"><span><span className="status-pip"/> Simulated AI, payments and email. No money moves; no messages are sent.</span><span>OPS / 01</span></div>
  </div>;
}

function Reveal({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  useEffect(() => { const observer = new IntersectionObserver(entries => entries.forEach(entry => { if (entry.isIntersecting) { entry.target.classList.add('revealed'); observer.unobserve(entry.target); } }), { threshold: .08 }); document.querySelectorAll('.reveal:not(.revealed)').forEach(el => observer.observe(el)); return () => observer.disconnect(); }, []);
  return <div className={cx('reveal', className)}>{children}</div>;
}

function Workflow() {
  const nodes = [['01', 'Customer', 'Request arrives'], ['02', 'AI agent', 'Classifies intent'], ['03', 'MCP tools', 'Retrieves context'], ['04', 'Policy', 'Checks rules'], ['05', 'Human', 'Approves action'], ['06', 'Execution', 'Records outcome']];
  const [active, setActive] = useState(0);
  const details = [
    'A support request enters the shared inbox and creates a durable agent run.',
    'The agent records the intent before moving through the request.',
    'MCP tools retrieve only the customer and order tied to this ticket.',
    'Server rules check the refund window and workspace limits.',
    'An administrator reviews the exact action and amount.',
    'Trusted code records the simulated outcome and the customer response.',
  ];
  return <div className="workflow-interactive"><div className="workflow-map" aria-label="Customer request flows through AI agent, MCP tools, policy, human approval and execution">{nodes.map(([number, title, subtitle], i) => <button type="button" className={cx('workflow-node', i === active && 'is-active')} key={number} onClick={() => setActive(i)} aria-pressed={i === active}><div className="workflow-node-head"><span>{number}</span><CircleDot size={16}/></div><strong>{title}</strong><small>{subtitle}</small>{i < nodes.length - 1 && <span className="workflow-connector"><i/></span>}</button>)}</div><div className="workflow-detail" aria-live="polite"><span>SELECTED / {nodes[active]![0]}</span><p>{details[active]}</p><ArrowRight size={16}/></div></div>;
}

function ApprovalPreview() {
  const [decision, setDecision] = useState<'PENDING' | 'APPROVED' | 'REJECTED'>('PENDING');
  return <div className="approval-illustration" aria-label="Illustrative approval preview">
    <div className="approval-illustration-head"><ShieldCheck size={17}/> {decision === 'PENDING' ? 'DECISION REQUESTED' : `ILLUSTRATIVE ${decision}`} <span>REFUND</span></div>
    <div className="approval-illustration-amount">$149.50</div>
    <div className="approval-illustration-meta">ORDER NS-1002 <span>•</span> POLICY PASSED</div>
    <div className="approval-illustration-actions">{decision === 'PENDING' ? <><button type="button" onClick={() => setDecision('REJECTED')}>Reject</button><button type="button" onClick={() => setDecision('APPROVED')}>Approve exact amount <ArrowRight size={14}/></button></> : <><span role="status">{decision === 'APPROVED' ? 'Approval recorded in this preview' : 'Rejection recorded in this preview'}</span><button type="button" onClick={() => setDecision('PENDING')}>Reset preview <RotateCcw size={13}/></button></>}</div>
    <small className="approval-illustration-disclaimer">Illustrative only · no real approval or refund</small>
  </div>;
}

export function LandingPage() {
  const demo = useStartDemo();
  return <div className="site landing"><SiteNav /><main>
    <section className="landing-hero" id="top"><div className="hero-grid"/><div className="hero-glow"/><div className="landing-container hero-inner"><div className="hero-overline"><span className="status-pip"/> AI OPERATIONS, UNDER YOUR CONTROL <span className="hero-overline-line"/></div><h1><span>Support on autopilot.</span><br/><em>Control stays yours.</em></h1><p>AI agents that answer your support inbox, check your store policies and ask for your approval before anything sensitive.</p><div className="hero-actions"><Link to="/register" className="landing-button landing-button-primary landing-button-large">Get started <ArrowRight size={17}/></Link><a href="#product" className="landing-button landing-button-outline landing-button-large">Explore demo <ArrowDown size={17}/></a></div><div className="hero-bottom"><span>BUILT FOR THE MOMENTS THAT MATTER</span><span>SCROLL TO EXPLORE <ArrowDown size={14}/></span></div></div></section>
    <section className="product-section landing-container" id="product"><Reveal className="section-intro"><div><span className="landing-index">01 / THE PRODUCT</span><h2>See the work.<br/><em>Trust the outcome.</em></h2></div><p>One customer request, every decision made visible. Explore the illustrative sequence below.</p></Reveal><Demo/></section>
    <section className="story-section landing-container" id="workflow"><Reveal className="story-heading"><span className="landing-index">02 / THE WORKFLOW</span><h2>Autonomy with<br/><em>a precise handoff.</em></h2><p>Agents investigate and prepare the work. Your rules decide what is eligible. Your team authorizes sensitive actions.</p></Reveal><Workflow/><div className="story-rule"><span>From message to resolution</span><span>Every transition recorded <ArrowRight size={15}/></span></div></section>
    <section className="editorial-section" id="capabilities"><div className="landing-container"><Reveal className="editorial-row"><div className="editorial-copy"><span className="landing-index">03 / AUTONOMOUS SUPPORT</span><h2>Answers begin with context.</h2><p>OpsDesk reads the request, finds the customer's order and moves straightforward work forward. The inbox keeps the full conversation within reach.</p></div><div className="editorial-visual conversation-visual"><div className="visual-head"><span>INBOX / REFUND REQUEST</span><span className="status-pip"/></div><div className="visual-message"><span>AM</span><p>The jacket from order NS-1002 doesn't fit. Could I get a refund?</p></div><div className="visual-agent"><span className="brand-mini"><BrandMark /></span><div><small>OPS AGENT</small><strong>Intent: REFUND</strong><p>Looking up the customer and order before taking action.</p></div></div><div className="visual-foot"><span>CONNECTED TO THE RUN</span><span>01 → 02</span></div></div></Reveal><Reveal className="editorial-row reverse"><div className="editorial-copy"><span className="landing-index">04 / MCP OPERATIONS</span><h2>Tools with a real job to do.</h2><p>Business tools retrieve customer and order data, evaluate policy, and prepare a specific action. Each call is visible in the run timeline.</p></div><div className="editorial-visual tools-visual"><div className="visual-head"><span>TOOL EXECUTION</span><span>MODEL CONTEXT PROTOCOL</span></div>{[['get_customer', 'Alex Morgan · 2 orders'], ['get_order', 'NS-1002 · delivered'], ['check_refund_eligibility', 'Eligible · within 30 days'], ['request_refund', 'Approval required']].map(([tool, result], i) => <div className="visual-tool" key={tool}><span className="visual-tool-index">0{i + 1}</span><code>{tool}</code><span className="visual-tool-result">{result}</span><Check size={14}/></div>)}<div className="visual-foot"><span>SERVER ENFORCED</span><span>04 CALLS</span></div></div></Reveal></div></section>
    <section className="control-section landing-container" id="controls"><Reveal className="control-header"><span className="landing-index">05 / CONTROL PLANE</span><h2>Approve the consequential.<br/><em>Observe everything.</em></h2><p>The agent can propose. Execution follows exact parameters and server enforced policy.</p></Reveal><div className="control-grid"><Reveal className="control-feature control-feature-large"><div className="control-label">HUMAN IN THE LOOP <span>01</span></div><ApprovalPreview/><h3>The final say is yours.</h3><p>Review the order, policy result, reasoning and amount before an administrator decides.</p></Reveal><Reveal className="control-feature"><div className="control-label">OBSERVABILITY <span>02</span></div><div className="observability-illustration"><div><span className="status-pip"/> RUN STARTED <small>10:42:06</small></div><div><Check size={13}/> get_customer <small>42 ms</small></div><div><Check size={13}/> get_order <small>38 ms</small></div><div><CircleDot size={13}/> awaiting approval <small>10:42:07</small></div></div><h3>Every step accounted for.</h3><p>Inspect tool calls, inputs, outcomes, errors and the full audit trail.</p></Reveal><Reveal className="control-feature"><div className="control-label">SAFETY CONTROLS <span>03</span></div><div className="safety-illustration"><div><span>Agent status</span><strong><span className="status-pip"/> Active</strong></div><div><span>Maximum steps</span><strong>Configured per workspace</strong></div><div><span>Emergency stop</span><strong>Available to admins</strong></div></div><h3>Designed to stop safely.</h3><p>Bounded runs, tenant isolation, duplicate protection and a workspace emergency stop.</p></Reveal></div></section>
    <section className="developer-section" id="developers"><div className="landing-container developer-layout"><Reveal><span className="landing-index">06 / FOR BUILDERS</span><h2>Real tools.<br/><em>Readable traces.</em></h2><p>OpsDesk exposes its business tools through a built-in MCP server. The agent calls these names; the server validates scope and policy.</p><button className="text-action" type="button" onClick={demo.start} disabled={demo.busy}>Explore the working demo <ArrowRight size={16}/></button></Reveal><Reveal className="terminal"><div className="terminal-head"><span><i/><i/><i/></span><span>opsdesk-business-tools / MCP</span><span>●</span></div><div className="terminal-body"><div><span className="terminal-line">01</span><span className="terminal-comment">// Tool names from the OpsDesk MCP server</span></div><div><span className="terminal-line">02</span><span className="terminal-key">tools/call</span> <span className="terminal-muted">→</span> <span className="terminal-value">get_customer</span></div><div><span className="terminal-line">03</span><span className="terminal-muted">             →</span> <span className="terminal-value">get_order</span></div><div><span className="terminal-line">04</span><span className="terminal-muted">             →</span> <span className="terminal-value">check_refund_eligibility</span></div><div><span className="terminal-line">05</span><span className="terminal-muted">             →</span> <span className="terminal-value">request_refund</span></div><div><span className="terminal-line">06</span><span className="terminal-comment">// Creates an approval request. No refund yet.</span></div><div><span className="terminal-line">07</span><span className="terminal-key">approval</span> <span className="terminal-muted">→</span> <span className="terminal-value">administrator decision</span></div><div><span className="terminal-line">08</span><span className="terminal-comment">// Execution is server controlled.</span></div></div><div className="terminal-foot"><Database size={14}/> BUILT-IN MCP SERVER <span>● CONNECTED</span></div></Reveal></div></section>
    <section className="final-section landing-container"><Reveal><span className="landing-index">THE NEXT SHIFT STARTS HERE</span><h2>Let the work move.<br/><em>Keep the control.</em></h2><div><Link to="/register" className="landing-button landing-button-primary landing-button-large">Get started <ArrowRight size={17}/></Link><button type="button" className="landing-button landing-button-outline landing-button-large" onClick={demo.start} disabled={demo.busy}>Open interactive demo <ArrowRight size={17}/></button></div><p>Gmail support inbox, Shopify customer and order sync, AI agent, MCP tools, human approvals and audit trail. Real-money refunds are off by default. Demo workspaces use simulated AI, payments and email.</p></Reveal></section>
  </main><footer className="footer landing-footer"><div className="landing-container footer-inner"><Link to="/"><BrandMark/></Link><span>Operations, with oversight.</span><div className="footer-links"><a href="/#product">Product</a><a href="/#workflow">Workflow</a><Link to="/login">Sign in</Link><Link to="/register">Get started</Link></div><span>© {new Date().getFullYear()} OpsDesk</span></div></footer></div>;
}
