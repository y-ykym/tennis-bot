// japanese-holidays(型定義が付いていない)のうち、lib/ が使う分だけの型
declare module 'japanese-holidays' {
  const Holidays: {
    // 祝日ならその名前、祝日でなければ undefined
    isHoliday(date: Date, furikae?: boolean): string | undefined;
  };
  export = Holidays;
}
