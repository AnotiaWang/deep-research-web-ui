export function buildGenUIPrompt(target: 'chat' | 'report'): string {
  const limit =
    target === 'chat'
      ? 'Max 1 per reply with brief prose. Never for greetings, clarification, short facts or progress.'
      : 'Max 1–3 per report; use prose elsewhere.'

  return `Optional visuals only for 2+ comparable entities, 3+ KPIs/time points, real tradeoffs or structured profiles. ${limit}
Use only verified numbers, dates and claims from learnings. Cite evidence indices as citations:[n] (positive integers); no bare URLs in text fields.
RFC6902 JSONL in \`\`\`spec, one patch per line. Start /root then /elements/<id>. Containers have children; leaves use []. No state, events or extra text.
\`\`\`spec
{"op":"add","path":"/root","value":"g"}
{"op":"add","path":"/elements/g","value":{"type":"MetricGrid","props":{},"children":["m"]}}
{"op":"add","path":"/elements/m","value":{"type":"MetricCard","props":{"label":"Cost","value":"£9","citations":[1]},"children":[]}}
\`\`\`
Props (? optional; citations? also allowed on all components):
Stack{direction?,gap?,title?}
Grid{columns?,gap?,title?}
MetricGrid{columns?,title?,subtitle?}
MetricCard{label,value,unit?,delta?,trend?,tone?,note?}
DataTable{title?,caption?,columns:[{key,label,align?,sortable?,format?}],rows:[{cells:{key:value},citations?,highlight?}],defaultSort?:{key,direction}}
ChartBlock{title,chartType:bar|line|stacked-bar,categories:[],series:[{name,values:[],citations?}],unit?,subtitle?,yMin?,yMax?,showLegend?}
Timeline{title?,items:[{date,title,detail?,status?,citations?}]}
ProsCons{title?,prosLabel?,consLabel?,pros:[],cons:[]} items:{text,detail?,citations?}
Callout{title?,body,tone?}
EntityCard{name,summary,category?,url?,urlLabel?,attributes?:[{label,value,citations?}],tags?}
KeyValue{title?,layout?,items:[{label,value,mono?,url?,citations?}]}`
}
