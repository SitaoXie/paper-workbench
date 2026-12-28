import {useEffect,useState} from 'react';
import {Check,Copy,Loader2,RefreshCw,X} from 'lucide-react';
import {buildMcpTask} from './agent-task';
import {useLocale} from './i18n';
import type {PreparedQuestionTask} from './question-task-store';
export type {PreparedQuestionTask} from './question-task-store';
export default function QuestionTaskBridge({binding,onClose,onRefresh}:{binding:PreparedQuestionTask;onClose:()=>void;onRefresh:()=>Promise<boolean>}){
  const {t}=useLocale();
  const [expanded,setExpanded]=useState(!!binding.clipboardError),[copied,setCopied]=useState(binding.copied),[refreshing,setRefreshing]=useState(false),[checked,setChecked]=useState(false),[error,setError]=useState('');
  const completed=binding.status==='completed';
  const [mcpText, setMcpText] = useState('');
  useEffect(()=>{setCopied(binding.copied);setMcpText('');if(binding.clipboardError)setExpanded(true);},[binding.agentTaskId,binding.copied,binding.clipboardError]);
  async function copy(mcp = false) {
    const selection = binding.metadata;
    let text = binding.task;
    try {
      if (mcp) text = buildMcpTask({
        task: 'save_answer', paperId: binding.paperId, conversationId: binding.conversationId,
        question: binding.boundQuestion, agentTaskId: binding.agentTaskId, language: binding.language,
        stylePrompt: binding.stylePrompt,
        selectionMode: selection === null ? 'clear' : !selection || selection.sourceScope || selection.pages ? 'inherit' : 'override',
        selectionQuote: selection?.quote, selectionPage: selection?.page, selectionPages: selection?.pages,
        sourceScope: selection?.sourceScope, readingId: selection?.readingId,
      });
      setMcpText(mcp ? text : '');
      await navigator.clipboard.writeText(text);
      setCopied(!mcp);
      setError('');
    } catch {
      setExpanded(true);
      setError(t('剪贴板不可用，可在下方手动复制。','Clipboard unavailable. Copy the task manually below.'));
    }
  }
  async function refresh(){setRefreshing(true);setChecked(false);setError('');try{await onRefresh();setChecked(true);}catch(reason){setError(reason instanceof Error?reason.message:String(reason));}finally{setRefreshing(false);}}
  return <section className="question-task-bridge" aria-label={t('订阅问答任务','Subscription question task')}>
    <header><strong>{completed?t('订阅回答已导入','Subscription answer imported'):t('订阅任务已准备','Subscription task ready')}</strong><button type="button" className="icon-button" aria-label={t('关闭订阅问答任务','Close subscription question task')} onClick={onClose}><X size={14}/></button></header>
    <p>{completed?t('已找到此任务在固定会话中的回答，可在上方继续阅读。','The answer for this task was found in its fixed conversation. Read it above.'):t('粘贴到已登录的 Codex / Claude 会话中执行。应用尚未提交此问题。','Paste into your signed-in Codex / Claude session. The app has not submitted this question.')}</p>
    <div className="question-task-actions">{!completed&&<button type="button" className="text-button" onClick={()=>void copy()}>{copied?<Check size={13}/>:<Copy size={13}/>} {copied?t('已复制任务','Task copied'):t('复制任务','Copy task')}</button>}
      {!completed && <button type="button" className="text-button" onClick={() => void copy(true)}>
        {mcpText && !error ? <Check size={13}/> : <Copy size={13}/>} {t('复制 MCP 任务', 'Copy MCP task')}
      </button>}
      <button type="button" className="text-button" disabled={refreshing} onClick={()=>void refresh()}>{refreshing?<Loader2 size={13} className="spin"/>:<RefreshCw size={13}/>} {t('刷新回答','Refresh answer')}</button><button type="button" className="text-button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?t('收起任务文本','Hide task text'):t('显示任务文本','Show task text')}</button></div>
    {expanded&&<div><small className="question-task-question">{binding.question}</small><textarea rows={4} readOnly value={mcpText || binding.task} aria-label={t('订阅问答任务文本','Subscription question task text')}/></div>}
    {checked&&!completed&&<p role="status">{t('已检查此会话，尚未找到与此任务匹配的问答。请确认代理保存了任务中的 agentTaskId；旧版或无关回答不会将任务标为完成。','Checked this conversation; no matching question and answer was found. Ensure the agent saved the task’s agentTaskId. Legacy or unrelated answers do not complete this task.')}</p>}
    {(error||binding.clipboardError&&!copied&&!mcpText)&&<p role="alert">{error||t('剪贴板不可用，可在下方手动复制。','Clipboard unavailable. Copy the task manually below.')}</p>}
  </section>;
}
