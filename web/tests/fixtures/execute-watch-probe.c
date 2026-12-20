#include <windows.h>
#include <shlobj.h>
#include <conio.h>

static const WCHAR directory[]=L"C:\\Watch";
static const WCHAR created[]=L"C:\\Watch\\new.txt";
static LRESULT CALLBACK proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    if (msg==WM_NCCREATE) return TRUE;
    if (msg!=WM_APP+1) return 0;
    LONG event=0;
    PIDLIST_ABSOLUTE *items=NULL;
    WCHAR path[MAX_PATH];
    HANDLE lock=SHChangeNotification_Lock((HANDLE)wp,(DWORD)lp,&items,&event);
    if (!lock || (event!=SHCNE_CREATE && event!=SHCNE_UPDATEDIR) || !items || !items[0] ||
        !SHGetPathFromIDListW(items[0],path))
        ExitProcess(41);
    LPCWSTR actual=path, expected=event==SHCNE_CREATE ? created : directory;
    while (*expected && *actual==*expected) { ++actual; ++expected; }
    if (*actual || *expected || !SHChangeNotification_Unlock(lock)) ExitProcess(42);
    _cputs(event==SHCNE_CREATE ? "Guest received file creation" : "Guest received directory rescan");
    return 0; /* Keep the watch live until the real Execute viewer unmounts. */
}

void start(void)
{
    static const WCHAR class_name[]=L"RieulExecuteWatchTest";
    WNDCLASSW cls={.lpfnWndProc=proc,.lpszClassName=class_name};
    if (!RegisterClassW(&cls)) ExitProcess(10);
    HWND hwnd=CreateWindowExW(0,class_name,class_name,WS_POPUP,0,0,32,32,NULL,NULL,NULL,NULL);
    if (!hwnd) ExitProcess(11);
    PIDLIST_ABSOLUTE pidl=NULL;
    if (SHParseDisplayName(directory,NULL,&pidl,0,NULL)!=S_OK || !pidl) ExitProcess(12);
    SHChangeNotifyEntry entry={pidl,FALSE};
    ULONG watch=SHChangeNotifyRegister(hwnd,SHCNRF_InterruptLevel|SHCNRF_NewDelivery,
        SHCNE_CREATE|SHCNE_UPDATEDIR,WM_APP+1,1,&entry);
    ILFree(pidl);
    if (!watch) ExitProcess(13);
    _cputs("Guest directory watch ready");
    MSG msg;
    while (GetMessageW(&msg,NULL,0,0)>0) DispatchMessageW(&msg);
    SHChangeNotifyDeregister(watch);
    ExitProcess(0);
}
