import { registerDecorator, ValidationOptions } from "class-validator";

/** A date string that is not after today (one day of slack for time zones). */
export function IsNotFutureDate(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: "isNotFutureDate",
      target: object.constructor,
      propertyName,
      options: { message: `${propertyName} cannot be in the future`, ...options },
      validator: {
        validate(value: unknown) {
          if (value === undefined || value === null || value === "") return true;
          const t = Date.parse(String(value));
          if (Number.isNaN(t)) return true; // @IsDateString reports the format error
          return t <= Date.now() + 24 * 60 * 60 * 1000 && t >= Date.parse("1950-01-01");
        }
      }
    });
  };
}
