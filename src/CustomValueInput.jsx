import { parseJsonList } from './json.js';
import Select from './Select.jsx';

export const fieldChoices = field => parseJsonList(field?.options_json);

export default function CustomValueInput({ field, value, onChange, onKeyDown, autoFocus = false }) {
  if (field?.field_type === 'select')
    return (
      <Select
        className="field"
        autoFocus={autoFocus}
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      >
        <option value="">—</option>
        {fieldChoices(field).map(option => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </Select>
    );
  return (
    <input
      autoFocus={autoFocus}
      type={
        field?.field_type === 'number'
          ? 'number'
          : field?.field_type === 'date'
            ? 'date'
            : field?.field_type === 'url'
              ? 'url'
              : 'text'
      }
      maxLength={1000}
      value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={onKeyDown}
    />
  );
}
