// Recognise concrete requests for command evidence. A quoted command in a
// document, or a question about a command, does not itself require execution.
export function callsForCommandEvidence({goal,acceptance,corrections=[]}) {
  const clauses=[goal,acceptance,...corrections].join('\n').split(/[。；;！？\n]/u);
  return clauses.some(clause=>{
    if (/(?:不(?:要|必|用|需|得)?|无需|禁止|免于)\s*(?:实际)?(?:执行|运行|跑)|(?:只需|只要|仅需|只|仅)(?:说明|解释|记录用法|描述|编写示例)|(?:如何|怎么|怎样)(?:执行|运行)|\b(?:how to|do not|don't|never|explain how to)\s+(?:run|execute)\b/iu.test(clause)) return false;
    return /(?:运行|执行|实跑|只跑|跑一下)\s*(?:(?:以下|这|上述|五条|两条|一条|验收|实际|指定的)*命令|[\s"'「『“\x60]*(?:python(?:3)?|py|pytest|node|npm|pnpm|git|cargo|dotnet|go|Get-Content|Get-ChildItem|cmd(?:\.exe)?)\b)|实跑(?:并|后)(?:保?留|交回|提交|提供)(?:存)?(?:原始)?(?:命令)?(?:回执|输出|退出码)/iu.test(clause) ||
      /\b(?:run|execute)\s+(?:the\s+following\s+command|(?:python3?|pytest|node|npm|pnpm|cargo|dotnet|go)\s+\S)/iu.test(clause) ||
      /(?:输出|stdout|stderr)[^。；\n]{0,24}退出码|退出码[^。；\n]{0,24}(?:输出|stdout|stderr)/iu.test(clause) &&
      /命令|交付|回执|提供|交回|返回|提交|含|列出|记录|\b(?:python3?|pytest|node|npm|pnpm)\s+\S/iu.test(clause);
  });
}

export function permitsRemovalTarget(contract) {
  const clauses=[contract.goal,contract.acceptance,...contract.corrections].join('\n').replace(/\\/gu,'/').toLowerCase().split(/[。；，,\n]/u);
  const target=contract.target.toLowerCase(), leaf=target.split('/').at(-1);
  const namedOutput=clauses.some(clause=>(clause.includes(target)||clause.includes(leaf)) &&
    /(?:新增|创建|建立|新建|生成|写入|产出|撰写|create|write)\s*/iu.test(clause) &&
    !/(?:不(?:要|必|用|需|得)?|无需|禁止|免于)\s*(?:新增|创建|建立|新建|生成|写入|产出|撰写)/u.test(clause));
  return !namedOutput && clauses.some(clause=>/(?:删除|移除|清理|清除|remove|delete|clean up)/iu.test(clause) &&
    !/(?:不(?:要|可|用|需|得)?|禁止|勿|无需|do not|never)\s*(?:删除|移除|清理|清除|remove|delete|clean up)/iu.test(clause));
}

// Permit the two native Windows read operations used by smoke tickets. A
// shell fragment, option, expansion, device name, or absolute path is outside
// this narrow grammar and must go through normal validation.
const safeOperand = value=>typeof value==='string' && value.length<=200 &&
  value.split(/[\\/]/u).every(part=>/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part) &&
    !/[ .]$/u.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part));

export function windowsReadArgv(argv) {
  if (argv.length===4 && /^cmd(?:\.exe)?$/iu.test(argv[0]) && /^\/c$/iu.test(argv[1]) &&
    /^(?:dir|type)$/iu.test(argv[2]) && safeOperand(argv[3])) return argv;
  if (argv.length!==3 || !/^(?:pwsh|powershell)(?:\.exe)?$/iu.test(argv[0]) || !/^-Command$/iu.test(argv[1])) return null;
  const match=/^(Get-ChildItem|Get-Content)\s+(?:(-LiteralPath|-Path)\s+)?(?:'([^']+)'|"([^"]+)"|([^\s'"]+))$/iu.exec(argv[2]);
  if (!match) return null;
  const file=match[3]??match[4]??match[5];
  return safeOperand(file)?[match[1],...(match[2]?[match[2]]:[]),file]:null;
}
