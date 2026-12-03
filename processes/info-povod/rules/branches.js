'use strict';
// Пустая дата проходит обе проверки контроллера и всплывает только в расчёте — то есть после
// обоих чтений. Поэтому формат проверяется до start: дальше дату никто не перепроверит.
function validateInput(params){
 if(!['yes','no'].includes(params.methodologyCheck))throw new Error('methodologyCheck: до start нужен ответ человека yes или no; ask не является решением');
 if(typeof params.runDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(params.runDate)||Number.isNaN(Date.parse(params.runDate))||new Date(params.runDate).toISOString().slice(0,10)!==params.runDate)throw new Error('runDate: нужна действительная дата прогона ГГГГ-ММ-ДД; пустое значение не подставляется датой машины');
}
function choose({step,params}){
 validateInput(params);
 if(step!=='methodology-gate')throw new Error('Для этой развилки требуется отдельное решение человека');
 return params.methodologyCheck==='yes'?{target:'check-methodology',reason:'Человек запросил сверку методики'}:{target:'fetch-sigma',reason:'Человек выбрал запуск без сверки методики'};
}
module.exports={choose,validateInput};
