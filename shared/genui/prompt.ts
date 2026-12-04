export function buildGenUIPrompt(target: 'chat' | 'report'): string {
  const limit =
    target === 'chat'
      ? 'Max 1 per reply. Never for greetings, clarification, short facts or progress. Do not repeat the new report’s MetricGrid.'
      : 'Max 1–3 per report.'

  return `Optional visuals: 2+ comparable entities, 3+ KPIs/time points, tradeoffs or profiles. ${limit}
Hardware/cost: ChartBlock for comparable numbers, MetricGrid for key specs, ProsCons for tradeoffs.
Use verified learnings and citations:[n] (positive integers). No bare URLs.
RFC6902 JSONL in \`\`\`spec: /root then /elements/<id>, one patch per line. Leaves use children:[]. No state or events.
\`\`\`spec
{"op":"add","path":"/root","value":"m"}
{"op":"add","path":"/elements/m","value":{"type":"MetricCard","props":{"label":"RAM","value":"4","unit":"GB","citations":[1]},"children":[]}}
\`\`\`
Props (? and citations optional):
Stack{direction?,gap?,title?}
Grid{columns?,gap?,title?}
MetricGrid{columns?,title?,subtitle?}
MetricCard{label,value,unit?,delta?,trend?,tone?,note?}
MetricCard.unit only for numeric-only value strings; omit for "2 核 / 4 GB" or "£9".
DataTable{title?,caption?,columns:[{key,label,align?,sortable?,format?}],rows:[{cells:{key:value},citations?,highlight?}],defaultSort?:{key,direction}}
ChartBlock{title,chartType:bar|line|stacked-bar,categories:[],series:[{name,values:[],citations?}],unit?,subtitle?,yMin?,yMax?,showLegend?}
Timeline{title?,items:[{date,title,detail?,status?,citations?}]}
ProsCons{title?,prosLabel?,consLabel?,pros:[],cons:[]} items:{text,detail?,citations?}
Callout{title?,body,tone?}
EntityCard{name,summary,category?,url?,urlLabel?,attributes?:[{label,value,citations?}],tags?}
KeyValue{title?,layout?,items:[{label,value,mono?,url?,citations?}]}`
}
