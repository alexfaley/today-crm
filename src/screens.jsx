// today CRM: экраны грузятся отдельными файлами при первом открытии (главный файл был 760 КБ); после
// входа остальные подкачиваются в простое (prefetchScreens), так что переходы между разделами остаются мгновенными
import React from 'react';
import { t as tr } from './i18n.js';
import { quiet } from './quiet.js';

const SCREENS = {
  DealPage: () => import('./DealPage.jsx'),
  DealSkeleton: () => import('./DealSkeleton.jsx'),
  Reports: () => import('./Reports.jsx'),
  SettingsPage: () => import('./SettingsPage.jsx'),
  SearchPage: () => import('./SearchPage.jsx'),
  InboxPage: () => import('./InboxPage.jsx'),
  // раздел «Диалоги»: переписка в мессенджерах по всем сделкам (server/comms/chat-list.js)
  DialogsPage: () => import('./DialogsPage.jsx'),
  EntityPage: () => import('./EntityPage.jsx'),
  EntityList: () => import('./EntityList.jsx'),
  PipelineDesigner: () => import('./PipelineDesigner.jsx'),
  Duplicates: () => import('./Duplicates.jsx'),
  FilesView: () => import('./FilesView.jsx'),
  PublicLeadForm: () => import('./PublicLeadForm.jsx'),
  // страница приглашения гостя /invite/<токен> — без входа
  InvitePage: () => import('./InvitePage.jsx'),
  TasksView: () => import('./TasksView.jsx'),
  MobileTasks: () => import('./MobileTasks.jsx'),
  MobileDay: () => import('./MobileDay.jsx'),
  MobileSearch: () => import('./MobileSearch.jsx'),
  MobileDeals: () => import('./MobileDeals.jsx'),
  MobileEntities: () => import('./MobileEntities.jsx'),
  DealQuickPanel: () => import('./DealQuickPanel.jsx'),
  // окно чата справа и плашки свёрнутых (src/ChatDock.jsx)
  ChatWindow: () => import('./ChatWindow.jsx'),
  ChatRoot: () => import('./ChatRoot.jsx'),
  // окно «Такой контакт уже есть» (src/duplicate-ask.js)
  DuplicateDialog: () => import('./DuplicateDialog.jsx'),
  // окно «Копировать воронку» из меню «Сделки»
  PipelineCopyDialog: () => import('./PipelineCopyDialog.jsx'),
  // окна по кнопке (запас бюджета главного файла): «Вид карточки» воронки, «Управление тегами»
  DealCardLayoutEditor: () => import('./DealCardLayoutEditor.jsx'),
  DealTagManager: () => import('./DealTagManager.jsx'),
};
export const DealPage = React.lazy(SCREENS.DealPage);
export const DealSkeleton = React.lazy(SCREENS.DealSkeleton);
export const Reports = React.lazy(SCREENS.Reports);
export const SettingsPage = React.lazy(SCREENS.SettingsPage);
export const SearchPage = React.lazy(SCREENS.SearchPage);
export const InboxPage = React.lazy(SCREENS.InboxPage);
export const DialogsPage = React.lazy(SCREENS.DialogsPage);
export const MailingPage = React.lazy(() => import('./MailingPage.jsx'));
export const EntityPage = React.lazy(SCREENS.EntityPage);
export const EntityList = React.lazy(SCREENS.EntityList);
export const PipelineDesigner = React.lazy(SCREENS.PipelineDesigner);
export const Duplicates = React.lazy(SCREENS.Duplicates);
export const FilesView = React.lazy(SCREENS.FilesView);
export const PublicLeadForm = React.lazy(SCREENS.PublicLeadForm);
export const InvitePage = React.lazy(SCREENS.InvitePage);
export const TasksView = React.lazy(SCREENS.TasksView);
export const MobileTasks = React.lazy(SCREENS.MobileTasks);
export const MobileDay = React.lazy(SCREENS.MobileDay);
export const MobileSearch = React.lazy(SCREENS.MobileSearch);
export const MobileDeals = React.lazy(SCREENS.MobileDeals);
export const MobileEntities = React.lazy(SCREENS.MobileEntities);
export const DealQuickPanel = React.lazy(SCREENS.DealQuickPanel);
export const ChatWindow = React.lazy(SCREENS.ChatWindow);
export const ChatRoot = React.lazy(SCREENS.ChatRoot);
export const DuplicateDialog = React.lazy(SCREENS.DuplicateDialog);
export const PipelineCopyDialog = React.lazy(SCREENS.PipelineCopyDialog);
export const DealCardLayoutEditor = React.lazy(SCREENS.DealCardLayoutEditor);
export const DealTagManager = React.lazy(SCREENS.DealTagManager);
let prefetched = false;
export const prefetchScreens = () => {
  if (prefetched) return;
  prefetched = true;
  const idle = window.requestIdleCallback || (fn => setTimeout(fn, 1200));
  idle(() => Object.values(SCREENS).forEach(load => load().catch(quiet('загрузка экранов заранее'))));
};
export const ScreenLoading = () => <div className="center-load">{tr('Загружаем…')}</div>;
