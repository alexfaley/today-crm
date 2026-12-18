import { quiet } from './quiet.js';
import { useEffect, useState } from 'react';
import { api } from './api.js';

// today CRM: название сделки по умолчанию — её номер из ссылки, «#4578». В пустом поле названия
// он виден серой подсказкой; не вписали своё — сервер так и назовёт сделку (server/routes/deals.js, dealNumberName).
export const dealNumberName = id => `#${id}`;

// подсказка для новой сделки: номер, который она получит
export function useNextDealName() {
  const [name, setName] = useState('');
  useEffect(() => {
    let alive = true;
    api('/deals/next-number')
      .then(({ number }) => alive && number && setName(dealNumberName(number)))
      .catch(quiet('номер новой сделки'));
    return () => {
      alive = false;
    };
  }, []);
  return name;
}
