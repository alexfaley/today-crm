import { t as tr } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { inlineHtml, toHtml, toMarkdown } from './rich-text-html.js';
import './rich-text.css';

// today CRM: мини-редактор как в задачнике Lemonarder — [Ж] [К] [• список], поле растёт по тексту.
// Хранится обычный текст с пометками: **жирный**, _курсив_, строки «• пункт». HTML в базу не попадает.

export function RichText({ text, className }) {
  return <div className={'rich-text ' + (className || '')} dangerouslySetInnerHTML={{ __html: toHtml(text) }} />;
}

// текст задачи одной строкой с жирным и курсивом (списки задач, быстрое окно, телефон); HTML — inlineHtml
export function RichLine({ text, className }) {
  return <span className={className} dangerouslySetInnerHTML={{ __html: inlineHtml(text) }} />;
}

// today CRM: toolbarLead — поля перед кнопками оформления (срок, исполнитель, тип задачи) в одну строку; курсива нет
// list=false — без кнопки «• список» (в задаче вместо неё «Чек-лист»). Рамку рисует обёртка поля
// (у самого поля её нет), внутри рамки: текст, below — пункты чек-листа под текстом, footer — нижняя строка справа
// (скрепка и кнопка отправки в карточке сделки); inputAddon — значок в правом нижнем углу текста
// (скрепка в узком окне, прежняя раскладка)
export function RichInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  onSubmit,
  onPasteFiles,
  inputRef,
  toolbarExtra,
  toolbarLead,
  toolbarHost,
  inputAddon,
  missing = false,
  list = true,
  below,
  footer,
}) {
  const ref = useRef(null);
  // перетаскивание файла в поле: тот же путь, что вставка из буфера — onPasteFiles
  const [dropping, setDropping] = useState(false);
  const carriesFiles = e => onPasteFiles && [...(e.dataTransfer?.types || [])].includes('Files');
  const dragOver = e => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };
  const dragLeave = e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false);
  };
  const drop = e => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    setDropping(false);
    const files = [...e.dataTransfer.files];
    if (files.length) onPasteFiles(files);
  };
  useEffect(() => {
    if (inputRef) inputRef.current = ref.current;
  }, [inputRef]);
  useEffect(() => {
    const el = ref.current;
    if (el && toMarkdown(el) !== String(value || '')) el.innerHTML = value ? toHtml(value) : '';
  }, [value]);
  const cmd = c => {
    ref.current?.focus();
    document.execCommand(c, false, null);
    onChange(toMarkdown(ref.current));
  };
  const onPaste = e => {
    const files = [...e.clipboardData.items]
      .filter(i => i.kind === 'file')
      .map(i => i.getAsFile())
      .filter(Boolean);
    if (files.length && onPasteFiles) {
      e.preventDefault();
      onPasteFiles(files);
      return;
    }
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  };
  // toolbarHost — чужое место для кнопок оформления (строка вкладок примечания), поле при этом на своём месте
  const toolbar = (
    <div
      className={'rich-toolbar' + (toolbarLead ? ' has-lead' : '')}
      role="toolbar"
      aria-label={tr('Оформление текста')}
    >
      {toolbarLead}
      <span className="rich-toolbar-buttons">
        <button
          type="button"
          className="btn btn-sm"
          title={tr('Жирный (Cmd+B)')}
          onMouseDown={e => e.preventDefault()}
          onClick={() => cmd('bold')}
        >
          <b>{tr('Ж')}</b>
        </button>
        {list && (
          <button
            type="button"
            className="btn btn-sm"
            title={tr('Маркированный список')}
            onMouseDown={e => e.preventDefault()}
            onClick={() => cmd('insertUnorderedList')}
          >
            {tr('• список')}
          </button>
        )}
        {toolbarExtra}
      </span>
    </div>
  );
  return (
    <div className="rich-input">
      {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar}
      <div
        className={'rich-editable-wrap' + (dropping ? ' is-dropping' : '')}
        data-drop-hint={tr('Отпустите, чтобы прикрепить')}
        onDragEnter={dragOver}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
      >
        <div className="rich-editable-part">
          <div
            ref={ref}
            // missing — нажали «Сохранить» с пустым полем: розовая рамка и подсказка (src/required-hint.css)
            className={
              'rich-editable' +
              (inputAddon ? ' has-addon' : '') +
              (missing ? ' is-missing' : '') +
              (String(value || '').trim() ? '' : ' is-empty')
            }
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label={ariaLabel}
            data-placeholder={placeholder}
            onInput={e => onChange(toMarkdown(e.currentTarget))}
            onPaste={onPaste}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onSubmit?.();
              } else if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
                e.preventDefault();
                cmd('bold');
              } else if ((e.metaKey || e.ctrlKey) && e.key === 'i') {
                e.preventDefault();
              }
            }}
          />
          {inputAddon && <span className="rich-input-addon">{inputAddon}</span>}
        </div>
        {below}
        {footer && <div className="rich-input-foot">{footer}</div>}
      </div>
    </div>
  );
}
