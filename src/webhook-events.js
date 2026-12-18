// today CRM: события вебхуков в «Настройки → Интеграции». call.requested и message.send — действия менеджера для мостика
// подключения «Звонки и переписка» (server/comms/actions.js): уходят только вебхуку своего подключения. В форме общего
// вебхука их нет (финальная проверка, M6): подписка на них общего адреса ничего бы не принесла
export const LINK_EVENTS = ['call.requested', 'message.send'];
export const GENERAL_EVENTS = ['lead.created', 'deal.created', 'deal.stage_changed'];
